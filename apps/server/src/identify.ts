import { parseIdentifyProof } from "@folkstats/core";
import type { SecretBox } from "./auth/secret-box.js";
import { checkIdentifyProof } from "./identify-proof.js";
import type {
	IdentityLinker,
	LinkCounters,
	StoredLinkOutcome,
} from "./identity-links.js";
import type { VerifiedVisitor } from "./persistence.js";
import type { KeyStore } from "./store/key-store.js";
import type { Site } from "./store/site-store.js";
import type {
	IdentifyClient,
	SessionRef,
	VisitorResolver,
} from "./visitors.js";

/**
 * Proven identify (#83). The only two ways to link a session to a user, and
 * both call `linkSession` of #79. See "`identify` has to be proven" in
 * docs/architecture.md.
 *
 * - From the site's backend, through `POST /v1/identify` with an API key that
 *   holds `ingest` (the route checks the key's site). The backend passes on
 *   the address and the user agent of the browser's request, which find the
 *   visitor's open session. The key is the proof.
 * - From the browser, through an `identify` on `POST /api/event`, with a proof
 *   the site's backend made with the site's identify secret
 *   (`identify-proof.ts`). The session is the one the request's own address
 *   and user agent find. Without a proof that checks, nothing is looked up
 *   and nothing is linked, and the reason is counted.
 *
 * No open session means nothing is linked, and the answer says so. The
 * address and the user agent go to the resolver, which hashes and drops them.
 * Nothing here logs, and no answer holds anything from the request or
 * anything about any other user.
 */

/** What an identify did, as one fixed word. */
export const IDENTIFY_OUTCOMES = [
	"linked",
	"already_linked",
	"shared",
	"no_session",
	"session_ended",
	"session_not_stored",
	"shared_visitor",
	"invalid_user_id",
] as const;
export type IdentifyOutcome = (typeof IDENTIFY_OUTCOMES)[number];

/** Why a browser identify was not even looked at, by its proof. */
export const BROWSER_IDENTIFY_DROPS = [
	"unsigned",
	"bad_proof",
	"expired",
	"ahead",
	"no_secret",
] as const;
export type BrowserIdentifyDrop = (typeof BROWSER_IDENTIFY_DROPS)[number];

/**
 * Counts since the server started, kept in memory. #66 exposes them with the
 * other drop counters.
 */
export interface IdentifyCounters {
	/** Browser identifies refused for their proof, by reason. */
	browserDropped: Record<BrowserIdentifyDrop, number>;
	/** Identifies that found no open session, by path. */
	noSession: { browser: number; backend: number };
	/** What the links did, from `linkSession`. */
	links: LinkCounters;
}

export interface BackendIdentify {
	/** Set only by a backend identify with an ingest key (#250). */
	kind?: "agent";
	site: Site;
	userId: string;
	/** The address and the user agent of the browser's request, as the backend received them. */
	client: { address: string; userAgent: string };
	at: Date;
}

export interface BrowserIdentify {
	verified?: VerifiedVisitor;
	site: Site;
	userId: string;
	/** As the browser sent it. Untrusted text. */
	proof?: string;
	/** The browser's own request. */
	client: { socketAddress: string | undefined; headers: Headers };
	at: Date;
}

export interface Identifier {
	fromBackend(input: BackendIdentify): Promise<IdentifyOutcome>;
	/** The outcome, or why the proof was refused. The endpoint answers 202 either way. */
	fromBrowser(
		input: BrowserIdentify,
	): Promise<IdentifyOutcome | BrowserIdentifyDrop>;
	/**
	 * Links the checkout session a revenue event named to the event's user
	 * (#18). The `revenue` key that sent the event is held by the site's
	 * backend only, so the link's proof is `backend`.
	 */
	fromPayment(input: PaymentLink): Promise<StoredLinkOutcome>;
	counters(): IdentifyCounters;
}

/** Track only the site and timestamp while an identify waits for a write or lock (#202). */
export function trackPendingLinks(identifier: Identifier): Identifier & {
	oldestPending(siteId: string): Date | null;
} {
	const pending = new Set<{ siteId: string; at: Date }>();
	async function track<T>(
		siteId: string,
		at: Date,
		write: () => Promise<T>,
	): Promise<T> {
		const link = { siteId, at };
		pending.add(link);
		try {
			return await write();
		} finally {
			pending.delete(link);
		}
	}
	return {
		counters: () => identifier.counters(),
		fromBackend: (input) =>
			track(input.site.id, input.at, () => identifier.fromBackend(input)),
		fromBrowser: (input) =>
			track(input.site.id, input.at, () => identifier.fromBrowser(input)),
		fromPayment: (input) =>
			track(input.session.siteId, input.at, () =>
				identifier.fromPayment(input),
			),
		oldestPending(siteId) {
			let oldest: Date | null = null;
			for (const link of pending) {
				if (link.siteId === siteId && (oldest === null || link.at < oldest))
					oldest = link.at;
			}
			return oldest;
		},
	};
}

export interface PaymentLink {
	session: SessionRef;
	userId: string;
	at: Date;
}

export interface IdentifierOptions {
	keys: Pick<KeyStore, "getIdentifySecret">;
	/** Opens the sealed identify secrets. */
	box: SecretBox;
	linker: IdentityLinker;
	visitors: Pick<VisitorResolver, "openSession">;
}

export function createIdentifier(options: IdentifierOptions): Identifier {
	const { keys, box, linker, visitors } = options;
	const browserDropped = Object.fromEntries(
		BROWSER_IDENTIFY_DROPS.map((reason) => [reason, 0]),
	) as Record<BrowserIdentifyDrop, number>;
	const noSession = { browser: 0, backend: 0 };

	/** The secrets of a site that check a proof at `at`, the current one first. */
	async function secretsOf(site: Site, at: Date): Promise<string[]> {
		const stored = await keys.getIdentifySecret(site.id, at);
		if (stored === null) return [];
		const secrets: string[] = [];
		const current = box.open(stored, site.id);
		if (current !== null) secrets.push(current);
		if (stored.previous !== null && at < stored.previous.until) {
			const previous = box.open(stored.previous, site.id);
			if (previous !== null) secrets.push(previous);
		}
		return secrets;
	}

	async function link(
		site: Site,
		userId: string,
		client: IdentifyClient,
		proof: "backend" | "browser_proof",
		at: Date,
		path: "browser" | "backend",
		kind?: "agent",
		verified?: VerifiedVisitor,
	): Promise<IdentifyOutcome> {
		const session = await visitors.openSession({
			...(verified && { persistentId: verified.visitorId }),
			siteId: site.id,
			client,
			at,
		});
		if (session === null) {
			noSession[path]++;
			return "no_session";
		}
		// The browser path never makes the buffer write. Anyone can send it, so
		// it waits for the next regular flush instead (the review of #83).
		const result = await linker.linkSession({
			...(verified && { credential: verified.credential }),
			session,
			userId,
			proof,
			at,
			...(kind === "agent" ? { kind } : {}),
			write: path === "browser" ? "wait" : "force",
		});
		switch (result.outcome) {
			case "linked":
			case "already_linked":
			case "shared":
				return result.outcome;
			case "refused":
				return result.reason;
		}
	}

	return {
		counters: () => ({
			browserDropped: { ...browserDropped },
			noSession: { ...noSession },
			links: linker.counters(),
		}),
		fromPayment: (input) =>
			linker.linkStoredSession({ ...input, proof: "backend" }),
		fromBackend: (input) =>
			link(
				input.site,
				input.userId,
				input.client,
				"backend",
				input.at,
				"backend",
				input.kind,
			),
		async fromBrowser(input) {
			if (input.proof === undefined || input.proof === "") {
				browserDropped.unsigned++;
				return "unsigned";
			}
			// The shape first, so text that is not a proof costs no read of the
			// database and no decryption (the review of #83).
			if (parseIdentifyProof(input.proof) === null) {
				browserDropped.bad_proof++;
				return "bad_proof";
			}
			const secrets = await secretsOf(input.site, input.at);
			if (secrets.length === 0) {
				browserDropped.no_secret++;
				return "no_secret";
			}
			const checked = checkIdentifyProof({
				proof: input.proof,
				siteKey: input.site.siteKey,
				userId: input.userId,
				secrets,
				now: input.at,
			});
			if (checked !== "ok") {
				browserDropped[checked]++;
				return checked;
			}
			return link(
				input.site,
				input.userId,
				input.client,
				"browser_proof",
				input.at,
				"browser",
				undefined,
				input.verified,
			);
		},
	};
}
