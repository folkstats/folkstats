import { resolve } from "node:path";
import type { ApiClient, components } from "@folkstats/api-client";
import {
	CONFIG_VERSION,
	configFileSchema,
	looksLikeSecret,
	normalizeHostname,
	siteSlugSchema,
} from "@folkstats/core";
import { answer, connect, Failure, UnreachableError } from "../client.js";
import { type CommandContext, UsageError } from "../command.js";
import { publishConfig } from "../config-file.js";
import { printJson } from "../output.js";
import { type Files, files, localStack, saved } from "../setup-files.js";
import {
	liveNotice,
	printNotice,
	proposedNotice,
	type SetupNotice,
} from "../setup-notice.js";
import { siteBySlug } from "./sites.js";

const scopeError =
	"Existing setup needs METRICS_API_KEY with read and manage for all sites. A restricted key cannot add sites.";
const changed =
	"The site, config or grant differs from this setup. Check it before continuing.";
const keyShape = /^mmk_([a-z0-9]{12})_[a-zA-Z0-9_-]{43}$/;
const steps = [
	{
		step: "consent",
		why: "Only the site owner can decide whether to require consent before collection.",
	},
	{
		step: "purposes",
		why: "Only the owner can approve purposes separately for visits, identification, storage and payment links. Choose the fixed mode before creating the site.",
	},
	{
		step: "publication",
		why: "The operator must resolve the checklist and approve both drafts before publication. Setup publishes nothing.",
	},
	{
		step: "tls",
		why: "Only the domain operator controls the public hostname, DNS and TLS certificate.",
	},
	{
		step: "bootstrap",
		why: "Only an authorized operator can read METRICS_BOOTSTRAP_TOKEN on a remote unclaimed server.",
	},
	{
		step: "stripe",
		why: "Only the Stripe account holder can create optional restricted keys for METRICS_STRIPE_TEST_KEY or METRICS_STRIPE_LIVE_KEY in Extended.",
	},
	{
		step: "email",
		why: "Only the mailbox owner can open the signup link for optional email.",
	},
];

function report(
	ctx: CommandContext,
	notice: SetupNotice,
	done: string[],
	next: string[],
	extra: typeof steps = [],
) {
	const human = [...steps, ...extra];
	next.push(
		"Unverified integration. Find the existing consent category, initialization, change and withdrawal hooks. Keep gated tracking off until wired and tested. See docs/recipes/consent.md.",
		"Check GPC, server events, identify and delayed payment callbacks separately. Do not install a second banner.",
	);
	if (ctx.json) printJson(ctx.io, { done, next, human, notice });
	else
		for (const [label, lines] of [
			["Done", done],
			["Next", next],
			["Human", human.map((h) => `${h.step}  ${h.why}`)],
		] as const)
			for (const line of lines) ctx.io.out(`${label}  ${line}`);
	if (!ctx.json) printNotice(ctx.io, notice);
}

function destination(text: string | undefined) {
	const url = text ? URL.parse(text) : null;
	if (
		!url ||
		!/^[a-z0-9.:-]+$|^\[[a-f0-9:]+\]$/.test(url.hostname) ||
		(text !== url.origin && text !== `${url.origin}/`) ||
		(url.protocol !== "https:" &&
			!(
				url.protocol === "http:" &&
				["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)
			))
	)
		throw new UsageError(
			"Set METRICS_URL to a trusted HTTPS origin or an HTTP loopback origin.",
		);
	return url;
}

function restricted(
	key: { site_id: string | null; scopes: string[] },
	id: string,
) {
	return (
		key.site_id === id &&
		key.scopes.length === 2 &&
		key.scopes.includes("read") &&
		key.scopes.includes("manage")
	);
}

type Target = {
	slug: string;
	host: string;
	mode: "privacy" | "extended";
	consent: boolean;
};
async function provision(
	api: ApiClient,
	url: URL,
	storage: Files,
	target: Target,
	credential: string | null,
) {
	const { keys } = await answer(api.GET("/v1/keys"));
	const { slug, host, mode, consent } = target;
	if (credential) {
		const own = keys.find(
			(k) => k.id === credential.slice(4, 16) && k.revoked_at === null,
		);
		if (
			!own?.scopes.includes("read") ||
			!own.scopes.includes("manage") ||
			(!storage.repo && own.site_id !== null)
		)
			throw new Failure(scopeError);
	}

	const name = `Setup ${storage.nonce}`;
	const receiptPath = storage.file("site.json");
	const receipt = await saved(receiptPath);
	let site = await siteBySlug(api, slug);
	if (!site) {
		if (storage.repo || receipt) throw new Failure(changed);
		site = await answer(
			api.POST("/v1/sites", {
				body: {
					slug,
					name,
					hostnames: [host],
					settings: { analytics_mode: mode, require_consent: consent },
				} as components["schemas"]["CreateSite"],
			}),
		);
	}
	// A successful POST can lose its response. A slug alone is no proof
	// that setup created the site, even when the host and mode match.
	// Persist the UUID before removing the one-use setup name.
	const matches = (row: components["schemas"]["Site"]) =>
		row.archived_at === null &&
		!row.demo &&
		row.slug === slug &&
		row.hostnames.length === 1 &&
		row.hostnames[0] === host &&
		row.settings.analytics_mode === mode &&
		row.settings.require_consent === consent &&
		/^mm_[a-f0-9]{32}$/.test(row.site_key) &&
		/^[a-f0-9-]{36}$/.test(row.id);
	const binding = `${JSON.stringify({ ...target, id: site.id })}\n`;
	if (
		!matches(site) ||
		(receipt && receipt.text !== binding) ||
		(!receipt && site.name !== name) ||
		(storage.repo && (!receipt || site.name !== slug))
	)
		throw new Failure(changed);
	if (!receipt) await publishConfig(receiptPath, binding, null);
	if (site.name === name) {
		const updated = await answer(
			api.PATCH("/v1/sites/{id}", {
				params: { path: { id: site.id } },
				body: { name: slug },
			}),
		);
		if (
			!matches(updated) ||
			updated.id !== site.id ||
			updated.site_key !== site.site_key
		)
			throw new Failure(changed);
		site = updated;
	}
	if (site.name !== slug) throw new Failure(changed);
	const active = keys.filter((k) => k.name === name && k.revoked_at === null);
	const content = (secret: string) =>
		[
			`METRICS_URL=${url.origin}`,
			`METRICS_SITE_KEY=${site.site_key}`,
			`METRICS_API_KEY=${secret}`,
			"",
		].join("\n");
	if (storage.repo) {
		const grant = active[0];
		if (
			!credential ||
			active.length !== 1 ||
			!grant ||
			grant.id !== credential.slice(4, 16) ||
			!restricted(grant, site.id) ||
			storage.repo.text !== content(credential)
		)
			throw new Failure(changed);
		return liveNotice(api, site);
	}
	// A timeout may leave a key POST in flight and invisible to the next
	// GET. Persist one exclusive intent before sending it. Keep the receipt
	// even on success so a concurrent stale reader cannot issue another.
	const issuance = storage.file("grant.json");
	if (active.length || (await saved(issuance)))
		throw new Failure(
			"A Setup key request may still be pending. Have the owner verify completion, review and revoke any unsaved key, then follow the grant.json recovery instructions.",
		);
	await publishConfig(
		issuance,
		`${JSON.stringify({ site_id: site.id, name })}\n`,
		null,
	);
	const grant = await answer(
		api.POST("/v1/keys", {
			body: { name, site_id: site.id, scopes: ["read", "manage"] },
		}),
	);
	if (
		!restricted(grant, site.id) ||
		grant.name !== name ||
		keyShape.exec(grant.key)?.[1] !== grant.id ||
		!grant.id ||
		grant.key === credential
	)
		throw new Failure(changed);
	await publishConfig(storage.repository, content(grant.key), null);
	return liveNotice(api, site);
}

// Set only in the release bundle. Compose and the Dockerfile live in the
// trusted checkout. Never discover a compose project beside an installed CLI.
declare const MM_PACKAGED_CLI: boolean;
async function setupSite(ctx: CommandContext) {
	const { env, values } = ctx;
	const existing = values.existing === true;
	if (!existing && typeof MM_PACKAGED_CLI !== "undefined" && MM_PACKAGED_CLI)
		throw new UsageError(
			"Local setup requires the trusted source checkout. Use --existing to connect to a trusted server.",
		);
	const claim = values.claim === true;
	const mode = values["analytics-mode"] ?? "privacy";
	const choice = values["require-consent"] ?? env.METRICS_REQUIRE_CONSENT;
	const port = env.METRICS_PORT ?? "3210";
	if (
		(mode !== "privacy" && mode !== "extended") ||
		(choice !== undefined && choice !== "true" && choice !== "false")
	)
		throw new UsageError(
			"Choose privacy or extended and give --require-consent true or false.",
		);
	if (
		(!existing &&
			(env.METRICS_URL !== undefined ||
				env.METRICS_API_KEY !== undefined ||
				claim)) ||
		(claim && env.METRICS_API_KEY !== undefined)
	)
		throw new UsageError(
			"Use --existing for METRICS_URL and METRICS_API_KEY. Only use --claim for remote owner setup without an API key.",
		);
	if (!existing && (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535))
		throw new UsageError("Set METRICS_PORT to a valid local port.");
	const url = destination(
		existing ? env.METRICS_URL : `http://127.0.0.1:${port}`,
	);

	const email = env.METRICS_OWNER_EMAIL,
		password = env.METRICS_OWNER_PASSWORD;
	const ownerStep =
		(!existing || claim) && (!email || !password)
			? [
					{
						step: "owner",
						why: "Only the owner can choose METRICS_OWNER_EMAIL and METRICS_OWNER_PASSWORD. Set them in the environment.",
					},
				]
			: [];
	const slug = values.slug ?? env.METRICS_SITE_SLUG;
	const hostname = values.hostname ?? env.METRICS_HOSTNAME;
	if (!slug || !hostname)
		return report(
			ctx,
			proposedNotice(
				mode,
				choice === undefined ? undefined : choice === "true",
			),
			[],
			["Supply --slug and --hostname, then repeat setup."],
			[
				{
					step: "site",
					why: "The site operator must supply the public hostname and the site's slug.",
				},
				...ownerStep,
			],
		);
	const host =
		typeof hostname === "string" ? normalizeHostname(hostname) : null;
	if (
		!host ||
		typeof slug !== "string" ||
		!siteSlugSchema.safeParse(slug).success ||
		looksLikeSecret(slug) ||
		looksLikeSecret(host) ||
		[env.METRICS_OWNER_PASSWORD, env.METRICS_BOOTSTRAP_TOKEN].some(
			(v) => v && (host.includes(v) || slug.includes(v)),
		)
	)
		throw new UsageError("Give a valid --slug and one public --hostname.");
	const storage = await files(resolve(String(values.directory ?? ".")), {
		server: url.origin,
		slug,
		host,
		mode,
		existing,
		claim,
	});
	const config = (consent: boolean | undefined) => ({
		version: CONFIG_VERSION,
		site: { slug, hostnames: [host] },
		privacy: { mode, require_consent: consent },
	});
	const document = (consent: boolean | undefined) =>
		`${JSON.stringify(config(consent), null, 2)}\n`;
	const old = storage.current;
	const prior = [true, false].find((c) => document(c) === old?.text);
	const consent = choice === undefined ? prior : choice === "true";
	if (
		(old &&
			old.text !== document(consent) &&
			old.text !== document(undefined)) ||
		(storage.repo && prior === undefined)
	)
		throw new Failure(changed);
	if (
		consent !== undefined &&
		!configFileSchema.safeParse(config(consent)).success
	)
		throw new UsageError("The site details do not form a valid config.");
	if (old?.text !== document(consent))
		await publishConfig(storage.config, document(consent), old?.stat ?? null);
	if (consent === undefined)
		return report(
			ctx,
			proposedNotice(mode, consent),
			["Draft metrics.config.json"],
			["Ask the owner for --require-consent true or false, then repeat setup."],
			ownerStep,
		);
	const target = { slug, host, mode, consent } as const;
	const options = { url, ...ctx.provider };
	let notice: SetupNotice;
	const remoteKey = existing && !claim;
	let key = remoteKey ? env.METRICS_API_KEY : null;
	if (storage.repo) {
		const [address, publicKey, value, end, ...trailing] =
			storage.repo.text.split("\n");
		if (
			address !== `METRICS_URL=${url.origin}` ||
			!/^METRICS_SITE_KEY=mm_[a-f0-9]{32}$/.test(publicKey ?? "") ||
			end !== "" ||
			trailing.length
		)
			throw new Failure(changed);
		key = value?.startsWith("METRICS_API_KEY=") ? value.slice(16) : undefined;
	}
	if (remoteKey || storage.repo) {
		if (!key || !keyShape.test(key)) throw new Failure(scopeError);
		if (!existing) await localStack(storage, port, env);
		notice = await provision(
			connect({ ...options, apiKey: key }),
			url,
			storage,
			target,
			key,
		);
	} else {
		if (!email || !password)
			return report(
				ctx,
				proposedNotice(mode, consent),
				["metrics.config.json"],
				["Repeat setup after the owner sets credentials."],
				ownerStep,
			);
		const token = existing
			? env.METRICS_BOOTSTRAP_TOKEN
			: await localStack(storage, port, env);
		const api = connect({ ...options, apiKey: null });
		const status = (await api.GET("/v1/claim")).response.status;
		if (status === 204) {
			if (!token)
				return report(
					ctx,
					proposedNotice(mode, consent),
					["metrics.config.json"],
					[
						"Set METRICS_BOOTSTRAP_TOKEN on the operator's machine and repeat setup.",
					],
				);
			const result = await api.POST("/v1/claim", {
				body: { email, password, token },
			});
			if (result.response.status !== 204)
				throw new Failure(
					"The server refused the owner claim. Check the owner credentials and bootstrap token.",
				);
		} else if (status !== 404)
			throw new Failure("Could not check the owner claim.");
		const session = await api.POST("/v1/auth/sign-in", {
			body: { email, password },
		});
		const cookie = session.response.headers.get("set-cookie")?.split(";")[0];
		const csrf = session.data?.csrf_token;
		if (
			session.response.status !== 200 ||
			!cookie ||
			!/^mm_session=[\w-]+$/.test(cookie) ||
			!csrf ||
			!/^[\w-]+$/.test(csrf)
		)
			throw new Failure(
				"Owner sign-in failed. Check METRICS_OWNER_EMAIL and METRICS_OWNER_PASSWORD.",
			);
		api.use({
			onRequest({ request }) {
				request.headers.set("cookie", cookie);
				request.headers.set("x-csrf-token", csrf);
				return request;
			},
		});

		let signedOut = false;
		try {
			notice = await provision(api, url, storage, target, null);
		} finally {
			signedOut =
				(await api.POST("/v1/auth/sign-out", {})).response.status === 204;
		}
		if (!signedOut)
			throw new Failure(
				"Owner sign-out failed. Check the server before continuing.",
			);
	}
	report(
		ctx,
		notice,
		[
			"Prepared two notice drafts for review",
			existing ? "Existing server" : "Local Compose project",
			"Owner claimed",
			"Site and restricted read and manage key",
			"metrics.config.json",
			".molted-metrics/repository.env",
		],
		[
			"Protect the repository environment and load it for this site only. Run plan and doctor before adding tracking.",
		],
	);
}

// Setup handles privileged credentials. Never relay an API body, the
// contents of a file, an environment value or a process error.
export async function setup(ctx: CommandContext) {
	try {
		await setupSite(ctx);
	} catch (error) {
		if (error instanceof UnreachableError)
			throw new UnreachableError(
				"the setup destination",
				error.timedOut,
				error.seconds,
			);
		if (error instanceof UsageError || error instanceof Failure) throw error;
		throw new Failure(
			"Setup could not continue. Check file permissions, server access and " +
				scopeError,
		);
	}
}
