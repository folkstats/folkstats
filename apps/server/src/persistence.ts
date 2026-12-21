import { createHash, randomBytes } from "node:crypto";
import { cookieExpiry } from "@folkstats/core";
import { parseOrigin } from "./cors.js";
import type { Credential, PersistentStore } from "./store/event-store.js";
import type { Site } from "./store/site-store.js";

const attributes = "; Path=/; Secure; HttpOnly; SameSite=Lax";
const digest = (token: string) => createHash("sha256").update(token).digest();
const prefix = (site: Pick<Site, "siteKey">) => `__Host-mm_${site.siteKey}=`;
function presented(site: Pick<Site, "siteKey">, headers: Headers) {
	const values = (headers.get("cookie") ?? "")
		.split(";")
		.map((c) => c.trim())
		.filter((c) => c.startsWith(prefix(site)));
	const token = values[0]?.slice(prefix(site).length);
	return values.length === 1 && token && /^[a-zA-Z0-9_-]{43}$/.test(token)
		? digest(token)
		: null;
}
// Even if rate limits prevent the site lookup and registry delete, let the
// browser remove its own exact presented cookie. No database or cache work.
// Do not reflect arbitrary site keys or reveal the existence of a site.
export function expirePresented(
	siteKey: string,
	headers: Headers,
	respond: Respond,
) {
	if (
		headers.get("sec-fetch-site") !== "same-origin" ||
		parseOrigin(headers.get("origin") ?? undefined)?.scheme !== "https" ||
		!/^mm_[a-f0-9]{32}$/.test(siteKey) ||
		!presented({ siteKey }, headers)
	)
		return;
	respond(`${prefix({ siteKey })}${attributes}; Max-Age=0`);
}
function originOf(site: Site, headers: Headers) {
	if (headers.get("sec-fetch-site") !== "same-origin") return null;
	const origin = parseOrigin(headers.get("origin") ?? undefined);
	return origin?.scheme === "https" && site.hostnames.includes(origin.hostname)
		? origin.hostname
		: null;
}
export interface VerifiedVisitor {
	visitorId: Buffer;
	credential: Credential;
}
type Page = { id: Buffer; until: number; accepted: boolean; issuing?: Buffer };
type Candidate = { visitorId: Buffer; accept?: () => Promise<void> };
type Respond = (cookie: string) => void;

// The provisional id is independent of every address, user agent and cookie.
// Unpredictable single-page nonces never recover an issued visitor. If the
// process forgets the page a grant cannot claim anyone else's session.
export class Persistence {
	// A used entry has only an expiry. A browser refusing cookies then falls
	// back to daily counting instead of minting an id for every click.
	private readonly pages = new Map<string, Page | { until: number }>();
	private remember(key: string, value: Page | { until: number }) {
		if (!this.pages.has(key) && this.pages.size >= 10000) {
			const first = this.pages.keys().next().value;
			if (first !== undefined) this.pages.delete(first);
		}
		this.pages.set(key, value);
	}
	constructor(private readonly store: PersistentStore) {}
	private key(site: Site, nonce: string, host: string) {
		return [site.id, site.identityGeneration, host, nonce].join(":");
	}
	private page(key: string, at: Date): Page | { until: number } | undefined {
		const current = this.pages.get(key);
		if (current && current.until > +at) return current;
		this.pages.delete(key);
		return undefined;
	}

	async blocked(site: Site, headers: Headers, at: Date) {
		if (
			site.settings.identity_mode !== "persistent" ||
			!site.identityGeneration
		)
			return false;
		const hash = presented(site, headers);
		return (
			!!hash &&
			!!(await this.store.isBlocked?.(
				site.id,
				{ generation: site.identityGeneration, hash },
				at,
			))
		);
	}
	// The ids route has already checked Origin or the trusted forwarded host.
	async read(
		site: Site,
		headers: Headers,
		at: Date,
		consent: boolean,
		ids = false,
	): Promise<VerifiedVisitor | null> {
		if (
			site.settings.analytics_mode !== "extended" ||
			site.settings.identity_mode !== "persistent" ||
			!site.identityGeneration ||
			(!consent && site.settings.require_consent !== false) ||
			(site.settings.respect_gpc && headers.get("sec-gpc") === "1") ||
			!(ids && !headers.has("origin")
				? headers.get("sec-fetch-site") === "same-origin"
				: originOf(site, headers))
		)
			return null;
		const hash = presented(site, headers);
		if (!hash) return null;
		const credential = { generation: site.identityGeneration, hash };
		const visitorId = await this.store.read(site.id, credential, at);
		return visitorId ? { visitorId, credential } : null;
	}

	private async retire(site: Site, key: string, headers: Headers) {
		const pending = this.pages.get(key);
		this.pages.delete(key);
		const hash = presented(site, headers);
		if (hash) await this.store.revoke(site.id, hash);
		if (pending && "issuing" in pending && pending.issuing)
			await this.store.revoke(site.id, pending.issuing);
	}

	async control(
		site: Site,
		headers: Headers,
		at: Date,
		nonce: string,
		grant: boolean,
		respond: Respond,
	) {
		const host = originOf(site, headers);
		if (!host || site.settings.analytics_mode !== "extended") return;
		const key = this.key(site, nonce, host);
		if (!grant) {
			if (site.settings.identity_mode === "persistent")
				respond(`${prefix(site)}${attributes}; Max-Age=0`);
			await this.retire(site, key, headers);
			return;
		}
		if (await this.blocked(site, headers, at)) return;
		const current = this.page(key, at);
		if (
			!current ||
			!("id" in current) ||
			!current.accepted ||
			current.issuing ||
			site.settings.identity_mode !== "persistent"
		)
			return;
		if (await this.read(site, headers, at, true)) {
			this.pages.delete(key);
			return;
		}
		await this.promote(site, key, current, at, respond);
	}

	async prepare(
		site: Site,
		headers: Headers,
		at: Date,
		nonce: string,
		consent: boolean,
		reset: boolean,
		respond: Respond,
	): Promise<Candidate | null> {
		const host = originOf(site, headers);
		if (
			!host ||
			site.settings.analytics_mode !== "extended" ||
			site.settings.identity_mode !== "persistent" ||
			!site.identityGeneration
		)
			return null;
		const key = this.key(site, nonce, host);
		if (reset) await this.retire(site, key, headers);
		else {
			const verified = await this.read(site, headers, at, consent);
			if (verified) {
				this.remember(key, { until: +at + 30 * 60_000 });
				return verified;
			}
		}
		let page = this.page(key, at);
		if (page && (!("id" in page) || page.issuing)) return null;
		if (!page) {
			page = { id: randomBytes(16), until: +at + 30 * 60_000, accepted: false };
			this.remember(key, page);
		}
		const current = page;
		return {
			visitorId: current.id,
			accept: async () => {
				current.accepted = true;
				if (consent || site.settings.require_consent === false)
					await this.promote(site, key, current, at, respond);
			},
		};
	}

	private async promote(
		site: Site,
		key: string,
		current: Page,
		at: Date,
		respond: Respond,
	) {
		if (
			!site.identityGeneration ||
			this.page(key, at) !== current ||
			current.issuing
		)
			return;
		const token = randomBytes(32).toString("base64url");
		const hash = digest(token);
		current.issuing = hash;
		const expires = cookieExpiry(at, site.settings.cookie_lifetime);
		try {
			const issued = await this.store.issue(
				site.id,
				{ generation: site.identityGeneration, hash },
				current.id,
				expires,
			);
			if (!issued) return;
			if (this.pages.get(key) !== current) {
				await this.store.revoke(site.id, hash);
				return;
			}
			respond(
				prefix(site) +
					token +
					attributes +
					"; Max-Age=" +
					Math.floor((+expires - +at) / 1000),
			);
		} finally {
			if (this.pages.get(key) === current)
				this.remember(key, { until: current.until });
		}
	}
}
