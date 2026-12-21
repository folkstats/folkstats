import { randomBytes } from "node:crypto";
import {
	IDENTIFY_PREVIOUS_SECRET_MS,
	IDENTIFY_PROOF_VALID_MS,
	identifyProof,
} from "@folkstats/core";
import { describe, expect, it } from "vitest";
import { createSecretBox, newIdentifySecret } from "./auth/secret-box.js";
import { createIdentifier, trackPendingLinks } from "./identify.js";
import type { LinkInput, LinkResult } from "./identity-links.js";
import { readEventLimits } from "./ingest-limits.js";
import { readNameCaps } from "./name-register.js";
import type { SessionRecord } from "./store/event-store.js";
import type { Site } from "./store/site-store.js";
import { fakeKeyStore, testEncryptionKey } from "./test-helpers.js";
import type { OpenSessionInput } from "./visitors.js";

/**
 * The two proven ways to identify (#83), with the identity link of #79 and
 * the visitor resolver replaced by recorders, so each test sees what reached
 * them. The integration tests run the same paths on Postgres. Every secret,
 * site key and proof is made at run time.
 */

const NOW = new Date("2026-12-09T12:00:00.000Z");
const HOUR = 60 * 60 * 1000;

function site(): Site {
	return {
		id: crypto.randomUUID(),
		slug: "s",
		identityGeneration: null,
		name: "S",
		hostnames: ["s.test"],
		siteKey: `mm_${randomBytes(16).toString("hex")}`,
		timeZone: "UTC",
		baseCurrency: "USD",
		settings: {
			analytics_mode: "extended",
			identity_mode: "cookieless",
			cookie_lifetime: "P13M",
			marker_automation: false,
			retention_months: 24,
			excluded_paths: [],
			allowed_params: [],
			stale_after_minutes: 60,
			attribution_lookback_days: 30,
			attribution_settle_days: 7,
			...readEventLimits({}),
			...readNameCaps({}),
			require_consent: null,
			respect_gpc: true,
			strict: false,
			trait_keys: [],
			traits_allow_email: false,
			bots: "keep",
			bot_thresholds: {},
			default_kinds: ["person"],
			declared_bots: "count",
			stripe: {
				account_id_from: "none",
				account_id_key: null,
				require_site_tag: false,
				products: [],
			},
			traffic_rules: [],
		},
		archivedAt: null,
		isDemo: false,
		lastTestEventAt: null,
		pinnedAt: null,
		createdAt: NOW,
		updatedAt: NOW,
	} as Site;
}

function session(siteId: string): SessionRecord {
	return {
		id: crypto.randomUUID(),
		siteId,
		visitorId: randomBytes(16),
		startedAt: NOW,
		lastActivityAt: NOW,
		entryPage: "/",
		exitPage: "/",
		pageviews: 1,
		events: 1,
		source: null,
	};
}

async function setup(
	options: { open?: boolean; link?: (input: LinkInput) => LinkResult } = {},
) {
	const keys = fakeKeyStore();
	const box = createSecretBox(testEncryptionKey());
	const a = site();
	const b = site();
	const secrets = { a: newIdentifySecret(), b: newIdentifySecret() };
	await keys.setIdentifySecret(a.id, box.seal(secrets.a, a.id), NOW);
	await keys.setIdentifySecret(b.id, box.seal(secrets.b, b.id), NOW);
	const lookups: OpenSessionInput[] = [];
	const links: LinkInput[] = [];
	const open = session(a.id);
	const identifier = createIdentifier({
		keys,
		box,
		visitors: {
			openSession: async (input) => {
				lookups.push(input);
				return options.open === false ? null : open;
			},
		},
		linker: {
			linkStoredSession: async () => "linked",
			linkSession: async (input) => {
				links.push(input);
				return (
					options.link?.(input) ?? { outcome: "linked", session: input.session }
				);
			},
			counters: () => ({
				linked: 0,
				alreadyLinked: 0,
				shared: 0,
				refusedShared: 0,
				refusedEnded: 0,
				refusedNotStored: 0,
				refusedInvalid: 0,
			}),
		},
	});
	const browser = (over: {
		userId?: string;
		proof?: string;
		at?: Date;
		on?: Site;
	}) =>
		identifier.fromBrowser({
			site: over.on ?? a,
			userId: over.userId ?? "acct_a",
			...(over.proof === undefined ? {} : { proof: over.proof }),
			client: {
				socketAddress: "198.51.100.7",
				headers: new Headers({ "user-agent": "Browser/1" }),
			},
			at: over.at ?? NOW,
		});
	return {
		keys,
		box,
		a,
		b,
		secrets,
		identifier,
		lookups,
		links,
		open,
		browser,
	};
}

it("tracks overlapping links per site and clears refused or failed attempts (#202)", async () => {
	const { a, b, open, identifier } = await setup();
	let reject: (error: Error) => void = () => {};
	const wait = new Promise<never>((_, fail) => {
		reject = fail;
	});
	const tracked = trackPendingLinks({
		...identifier,
		fromPayment: () => wait,
	});
	const payment = tracked.fromPayment({
		session: open,
		userId: "acct_a",
		at: NOW,
	});
	const browser = tracked.fromBrowser({
		site: a,
		userId: "acct_a",
		client: { socketAddress: undefined, headers: new Headers() },
		at: NOW,
	});
	expect(tracked.oldestPending(b.id)).toBeNull();
	expect(await browser).toBe("unsigned");
	expect(tracked.oldestPending(a.id)).toEqual(NOW);
	reject(new Error("offline"));
	await expect(payment).rejects.toThrow("offline");
	expect(tracked.oldestPending(a.id)).toBeNull();
});

describe("a browser identify", () => {
	it("with a proof that checks links the sender's open session, found from its own request", async () => {
		const t = await setup();
		const proof = identifyProof(t.secrets.a, t.a.siteKey, "acct_a", NOW);
		expect(await t.browser({ proof })).toBe("linked");
		expect(t.lookups).toHaveLength(1);
		expect(t.lookups[0]?.siteId).toBe(t.a.id);
		expect("headers" in (t.lookups[0]?.client ?? {})).toBe(true);
		// It never makes the buffer write (the review of #83).
		expect(t.links).toEqual([
			{
				session: t.open,
				userId: "acct_a",
				proof: "browser_proof",
				at: NOW,
				write: "wait",
			},
		]);
	});

	it("without a proof links nothing, looks for no session and is counted as unsigned", async () => {
		const t = await setup();
		expect(await t.browser({})).toBe("unsigned");
		expect(t.lookups).toEqual([]);
		expect(t.links).toEqual([]);
		expect(t.identifier.counters().browserDropped.unsigned).toBe(1);
	});

	it("refuses a forged proof for someone else's id", async () => {
		const t = await setup();
		const forged = `v1.${NOW.getTime() / 1000}.${randomBytes(32).toString("base64url")}`;
		expect(await t.browser({ userId: "acct_victim", proof: forged })).toBe(
			"bad_proof",
		);
		expect(t.links).toEqual([]);
		expect(t.lookups).toEqual([]);
		expect(t.identifier.counters().browserDropped.bad_proof).toBe(1);
	});

	it("refuses a proof made for user A when it is sent for user B", async () => {
		const t = await setup();
		const forA = identifyProof(t.secrets.a, t.a.siteKey, "acct_a", NOW);
		expect(await t.browser({ userId: "acct_b", proof: forA })).toBe(
			"bad_proof",
		);
		expect(t.links).toEqual([]);
	});

	it("refuses a proof made with another site's secret", async () => {
		const t = await setup();
		const withB = identifyProof(t.secrets.b, t.a.siteKey, "acct_a", NOW);
		expect(await t.browser({ proof: withB })).toBe("bad_proof");
		// A proof made for site B, with its secret, sent to site A.
		const forB = identifyProof(t.secrets.b, t.b.siteKey, "acct_a", NOW);
		expect(await t.browser({ proof: forB })).toBe("bad_proof");
		expect(t.links).toEqual([]);
		// The same proof is good on site B.
		expect(await t.browser({ proof: forB, on: t.b })).toBe("linked");
	});

	it("refuses and counts a proof that expired and one made ahead of the clock", async () => {
		const t = await setup();
		const old = identifyProof(
			t.secrets.a,
			t.a.siteKey,
			"acct_a",
			new Date(NOW.getTime() - IDENTIFY_PROOF_VALID_MS - 1000),
		);
		expect(await t.browser({ proof: old })).toBe("expired");
		const ahead = identifyProof(
			t.secrets.a,
			t.a.siteKey,
			"acct_a",
			new Date(NOW.getTime() + HOUR),
		);
		expect(await t.browser({ proof: ahead })).toBe("ahead");
		expect(t.links).toEqual([]);
		expect(t.identifier.counters().browserDropped).toMatchObject({
			expired: 1,
			ahead: 1,
		});
	});

	it("refuses and counts a proof for a site with no identify secret", async () => {
		const t = await setup();
		t.keys.secrets.delete(t.a.id);
		const proof = identifyProof(t.secrets.a, t.a.siteKey, "acct_a", NOW);
		expect(await t.browser({ proof })).toBe("no_secret");
		expect(t.identifier.counters().browserDropped.no_secret).toBe(1);
		expect(t.links).toEqual([]);
	});

	it("takes a proof made with the previous secret for 24 hours after a rotation and not after", async () => {
		const t = await setup();
		const next = newIdentifySecret();
		await t.keys.setIdentifySecret(t.a.id, t.box.seal(next, t.a.id), NOW);
		const at = (ms: number) => new Date(NOW.getTime() + ms);
		const old = (when: Date) =>
			identifyProof(t.secrets.a, t.a.siteKey, "acct_a", when);
		expect(
			await t.browser({
				proof: identifyProof(next, t.a.siteKey, "acct_a", NOW),
			}),
		).toBe("linked");
		const last = at(IDENTIFY_PREVIOUS_SECRET_MS - 1);
		expect(await t.browser({ proof: old(last), at: last })).toBe("linked");
		const after = at(IDENTIFY_PREVIOUS_SECRET_MS);
		expect(await t.browser({ proof: old(after), at: after })).toBe("bad_proof");
	});

	it("reads no secret and opens none for text that is not a proof (review of #83)", async () => {
		const t = await setup();
		let reads = 0;
		let opens = 0;
		const get = t.keys.getIdentifySecret.bind(t.keys);
		t.keys.getIdentifySecret = (...args) => {
			reads++;
			return get(...args);
		};
		const open = t.box.open.bind(t.box);
		t.box.open = (...args) => {
			opens++;
			return open(...args);
		};
		const good = identifyProof(t.secrets.a, t.a.siteKey, "acct_a", NOW);
		const [, seconds, digest] = good.split(".") as [string, string, string];
		for (const proof of [
			"x",
			"v2.1.abc",
			`v1.${seconds}.${digest.slice(0, 42)}`,
			`v1.0${seconds}.${digest}`,
			`v1.${seconds}.${digest}=`,
		]) {
			expect(await t.browser({ proof }), proof).toBe("bad_proof");
		}
		expect({ reads, opens }).toEqual({ reads: 0, opens: 0 });
		expect(t.identifier.counters().browserDropped.bad_proof).toBe(5);
		expect(t.lookups).toEqual([]);
	});

	it("refuses a proof made with the previous secret at once after a rotation that drops it (review of #83)", async () => {
		const t = await setup();
		const next = newIdentifySecret();
		await t.keys.setIdentifySecret(t.a.id, t.box.seal(next, t.a.id), NOW, {
			previous: "drop",
		});
		const old = identifyProof(t.secrets.a, t.a.siteKey, "acct_a", NOW);
		expect(await t.browser({ proof: old })).toBe("bad_proof");
		expect(
			await t.browser({
				proof: identifyProof(next, t.a.siteKey, "acct_a", NOW),
			}),
		).toBe("linked");
	});

	it("links nothing and counts it when the sender has no open session", async () => {
		const t = await setup({ open: false });
		const proof = identifyProof(t.secrets.a, t.a.siteKey, "acct_a", NOW);
		expect(await t.browser({ proof })).toBe("no_session");
		expect(t.links).toEqual([]);
		expect(t.identifier.counters().noSession).toEqual({
			browser: 1,
			backend: 0,
		});
	});

	it("answers each refusal of the link as its reason", async () => {
		const t = await setup({
			link: (input) => ({
				outcome: "refused",
				reason: "session_ended",
				session: input.session,
			}),
		});
		const proof = identifyProof(t.secrets.a, t.a.siteKey, "acct_a", NOW);
		expect(await t.browser({ proof })).toBe("session_ended");
	});
});

describe("a backend identify", () => {
	it("links the session found from the address and the agent it passes on, with no proof", async () => {
		const t = await setup();
		const outcome = await t.identifier.fromBackend({
			site: t.a,
			userId: "acct_a",
			client: { address: "198.51.100.7", userAgent: "Browser/1" },
			at: NOW,
		});
		expect(outcome).toBe("linked");
		expect(t.lookups[0]?.client).toEqual({
			address: "198.51.100.7",
			userAgent: "Browser/1",
		});
		expect(t.links[0]?.proof).toBe("backend");
		// Behind an ingest key it may still make the buffer write, as #79 built it.
		expect(t.links[0]?.write).toBe("force");
	});

	it("answers no_session, already_linked and shared as words", async () => {
		const none = await setup({ open: false });
		const input = (t: Awaited<ReturnType<typeof setup>>) => ({
			site: t.a,
			userId: "acct_a",
			client: { address: "198.51.100.7", userAgent: "Browser/1" },
			at: NOW,
		});
		expect(await none.identifier.fromBackend(input(none))).toBe("no_session");
		expect(none.identifier.counters().noSession).toEqual({
			browser: 0,
			backend: 1,
		});
		const again = await setup({
			link: (i) => ({ outcome: "already_linked", session: i.session }),
		});
		expect(await again.identifier.fromBackend(input(again))).toBe(
			"already_linked",
		);
		const shared = await setup({
			link: () => ({ outcome: "shared", linked: false, session: null }),
		});
		expect(await shared.identifier.fromBackend(input(shared))).toBe("shared");
	});
});
