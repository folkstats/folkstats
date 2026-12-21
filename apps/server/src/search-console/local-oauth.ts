import { randomUUID } from "node:crypto";
import { siteSlugSchema } from "@folkstats/core";
import { hashToken, newToken } from "../auth/tokens.js";
import {
	type Context,
	confirmOAuth,
	eligibleProperties,
	type OAuthStart,
	ScopeError,
} from "../store/pg-search-console.js";
import { authUrl, exchange, type OAuthCredential } from "./oauth-client.js";
import { SEARCH_OAUTH_CALLBACK } from "./oauth-config.js";
import type { OAuthActions, OAuthPhase } from "./oauth-routes.js";

type Flow = {
	key: string;
	id: string;
	session: string;
	start: OAuthStart;
	expires: number;
	state: OAuthPhase;
	// Clear this pair before the first await in the callback.
	pending?: { hash: string; verifier: string };
	choice?: { credential: OAuthCredential; properties: string[] };
	confirming?: boolean;
	timer?: NodeJS.Timeout;
};
const lifetime = 10 * 60 * 1000;
const capacity = 64;

// Per application instance. A restart, another instance or a different
// owner session cannot resume a flow. Never persist an unconfirmed grant.
class Flows {
	private readonly active = new Map<string, Flow>();
	constructor(private readonly now: () => Date) {}
	private remove(f: Flow) {
		clearTimeout(f.timer);
		f.pending = undefined;
		f.choice = undefined;
		if (this.active.get(f.key) === f) this.active.delete(f.key);
	}
	finish(f: Flow, state: OAuthPhase) {
		this.remove(f);
		f.state = state;
		if (state === "idle") return;
		// Retain a brief explanation without provider material.
		this.active.set(f.key, f);
		f.timer = setTimeout(() => this.remove(f), 60_000).unref();
	}
	private expire(f: Flow) {
		// Confirm consumes an unexpired choice before doing I/O. Let that
		// one transaction settle without accepting a concurrent start or cancel.
		if (!f.confirming && (f.state === "pending" || f.state === "ready"))
			this.finish(f, "expired");
	}
	get(key: string) {
		const f = this.active.get(key);
		if (f && this.now().getTime() >= f.expires) this.expire(f);
		return f;
	}
	begin(session: string, start: OAuthStart) {
		const key = `${session}:${start.siteId}`;
		const previous = this.get(key);
		if (previous?.confirming) throw new ScopeError();
		if (previous) this.remove(previous);
		if (this.active.size >= capacity) throw new ScopeError();
		const state = newToken(),
			verifier = newToken();
		const f: Flow = {
			key,
			session,
			start,
			id: randomUUID(),
			expires: this.now().getTime() + lifetime,
			state: "pending",
			pending: { hash: hashToken(state).toString("hex"), verifier },
		};
		this.active.set(key, f);
		f.timer = setTimeout(() => this.expire(f), lifetime).unref();
		return {
			flow_id: f.id,
			state,
			challenge: hashToken(verifier).toString("base64url"),
		};
	}
	consume(session: string, state: string) {
		if (!/^[a-zA-Z0-9_-]{43}$/.test(state)) return;
		const hash = hashToken(state).toString("hex");
		for (const f of this.active.values()) {
			if (f.session !== session || f.pending?.hash !== hash) continue;
			const { verifier } = f.pending;
			f.pending = undefined;
			this.get(f.key);
			return { f, verifier };
		}
	}
	current(f: Flow) {
		return this.get(f.key) === f && f.state === "pending";
	}
}

export function localOAuth(
	x: Context,
	publicUrl: string | undefined,
): OAuthActions {
	const flows = new Flows(x.now);
	const origin = publicUrl && URL.parse(publicUrl);
	if (
		x.oauth &&
		(!origin || x.oauth.redirectUri !== origin.origin + SEARCH_OAUTH_CALLBACK)
	)
		throw new ScopeError();
	return {
		callbackHost: origin ? origin.host : undefined,
		async show(session, start) {
			const id = start.siteId;
			const key = `${session}:${id}`;
			const f = flows.get(key);
			if (
				f &&
				!f.confirming &&
				(f.state === "pending" || f.state === "ready")
			) {
				if (
					f.start.stamp !== start.stamp ||
					f.start.revision !== start.revision
				)
					flows.finish(f, "stale");
				else if (f.choice) {
					// Changes to other sites can make a parent domain ineligible
					// without changing this site's timestamp.
					const choice = f.choice;
					const visible = await eligibleProperties(
						x,
						id,
						f.start,
						choice.properties,
					);
					if (flows.get(key) !== f || f.choice !== choice)
						throw new ScopeError();
					if (visible.length !== choice.properties.length)
						flows.finish(f, "stale");
				}
			}
			const live = f && (f.state === "ready" || f.state === "pending");
			return {
				site_id: id,
				enabled: Boolean(x.oauth),
				property: start.property,
				schedule: start.schedule,
				refresh_days: start.refresh_days,
				method: start.method,
				state: f?.state ?? "idle",
				flow_id: live ? f.id : null,
				expires_at: live ? new Date(f.expires).toISOString() : null,
				hosts: start.hosts,
				properties: f?.choice?.properties ?? [],
			};
		},
		async start(session, start) {
			if (!x.oauth) throw new ScopeError();
			const { state, challenge, flow_id } = flows.begin(session, start);
			return {
				site_id: start.siteId,
				flow_id,
				url: authUrl(x.oauth, state, challenge),
			};
		},
		async cancel(session, id, flow) {
			const f = flows.get(`${session}:${id}`);
			if (!f || f.id !== flow || f.confirming) throw new ScopeError();
			flows.finish(f, "idle");
		},
		async confirm(session, id, { flow_id, ...choice }) {
			const f = flows.get(`${session}:${id}`);
			if (
				!x.oauth ||
				!f ||
				f.id !== flow_id ||
				!f.choice?.properties.includes(choice.property)
			)
				throw new ScopeError();
			const { credential } = f.choice;
			f.choice = undefined;
			f.state = "pending";
			f.confirming = true;
			try {
				const result = await confirmOAuth(x, id, f.start, credential, choice);
				if (flows.current(f))
					flows.finish(f, result.state === "connected" ? "idle" : "failed");
				return result;
			} catch (error) {
				if (flows.current(f))
					flows.finish(f, error instanceof ScopeError ? "stale" : "failed");
				throw error;
			} finally {
				f.confirming = false;
			}
		},
		async redeem(session, query) {
			if (!x.oauth) return "/";
			if (query.has("receipt") || query.getAll("state").length !== 1)
				return "/";
			const consumed = flows.consume(session, query.get("state") ?? "");
			if (!consumed) return "/";
			const { f, verifier } = consumed;
			const slug = siteSlugSchema.safeParse(f.start.slug);
			const location = slug.success ? `/s/${slug.data}/search` : "/";
			if (!flows.current(f)) return location;
			const code = query.get("code");
			if (
				query.has("error") ||
				!code ||
				code.length > 4096 ||
				query.getAll("code").length !== 1 ||
				query.getAll("iss").length > 1 ||
				query
					.getAll("iss")
					.some((issuer) => issuer !== "https://accounts.google.com")
			) {
				flows.finish(
					f,
					query.get("error") === "access_denied" ? "denied" : "failed",
				);
				return location;
			}
			try {
				const grant = await exchange(x.oauth, code, verifier, x.send);
				if (!flows.current(f)) return location;
				const properties = await eligibleProperties(
					x,
					f.start.siteId,
					f.start,
					grant.properties,
				);
				if (flows.current(f)) {
					if (properties.length) {
						f.choice = { properties, credential: grant.credential };
						f.state = "ready";
					} else flows.finish(f, "no_matches");
				}
			} catch (error) {
				if (flows.current(f))
					flows.finish(f, error instanceof ScopeError ? "stale" : "failed");
			}
			return location;
		},
	};
}
