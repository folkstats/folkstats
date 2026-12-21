import { createHash, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { identifyProof } from "@folkstats/core";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createApp } from "./app.js";
import { runMigrations } from "./db/migrate.js";
import { createEventBuffer, type EventBuffer } from "./event-buffer.js";
import { createIngestLimiter } from "./ingest-limits.js";
import { Persistence } from "./persistence.js";
import { PgEventStore } from "./store/pg-event-store.js";
import { PgKeyStore } from "./store/pg-key-store.js";
import { PgOwnerStore } from "./store/pg-owner-store.js";
import { PgSiteStore } from "./store/pg-site-store.js";
import type { Site } from "./store/site-store.js";
import {
	captureLogger,
	ownerSession,
	requestFromPeer,
	testEncryptionKey,
	testKey,
	testOptions,
} from "./test-helpers.js";
import { useScratchDatabase } from "./testing/scratch.js";
import { createVisitorResolver } from "./visitors.js";

const scratch = useScratchDatabase();
const limiter = createIngestLimiter();
const start = new Date();
const day = 86400000;
let app: ReturnType<typeof createApp>;
let sites: PgSiteStore;
let buffer: EventBuffer;
let owner: Awaited<ReturnType<typeof ownerSession>>;
let serial = 0;
beforeAll(async () => {
	const { pool } = scratch();
	await runMigrations({
		pool,
		directory: resolve(import.meta.dirname, "../../../db/migrations"),
	});
	sites = new PgSiteStore(pool);
	const store = new PgEventStore(pool);
	await store.ensurePartitions(start, new Date(+start + 21 * day));
	const { logger } = captureLogger();
	const owners = new PgOwnerStore(pool);
	owner = await ownerSession(owners);
	buffer = createEventBuffer({ store, logger });
	app = createApp(
		testOptions({
			dashboardOrigin: "http://127.0.0.1:9",
			store,
			sink: buffer,
			ingestLimiter: limiter,
			sites,
			owners,
			logger,
			keys: new PgKeyStore(pool),
			encryptionKey: testEncryptionKey(),
			visitors: createVisitorResolver({ store }),
		}),
	);
	vi.useFakeTimers({ toFake: ["Date"], now: start });
});
afterAll(async () => {
	vi.useRealTimers();
	await buffer.drain();
});
async function site(
	consent: boolean | null = true,
	mode: "persistent" | "privacy" | "cookieless" = "persistent",
	lifetime = "P13M",
) {
	const slug = `store${++serial}`;
	return sites.create({
		name: slug,
		slug,
		baseCurrency: "USD",
		timeZone: "UTC",
		hostnames: [`${slug}.test`],
		settings:
			mode === "persistent"
				? {
						analytics_mode: "extended",
						identity_mode: "persistent",
						require_consent: consent,
						cookie_lifetime: lifetime,
					}
				: { analytics_mode: mode === "privacy" ? "privacy" : "extended" },
	});
}
const page = (path: string) => ({
	type: "pageview",
	url: `https://shop.test/${path}`,
});
const peer = "203.0.113.14";
async function send(
	s: Site,
	fields: Record<string, unknown>,
	cookie = "",
	headers: Record<string, string> = {},
) {
	const res = await requestFromPeer(app, peer, "/api/event", {
		method: "POST",
		headers: {
			"content-type": "text/plain",
			"user-agent": "Test/1",
			origin: `https://${s.hostnames[0]}`,
			"sec-fetch-site": "same-origin",
			cookie,
			...headers,
		},
		body: JSON.stringify({
			site: s.siteKey,
			persistence: randomUUID(),
			...fields,
			...(typeof fields.url === "string"
				? { url: fields.url.replace("shop.test", s.hostnames[0] ?? "") }
				: {}),
		}),
	});
	expect(res.status).toBe(202);
	expect((await res.text()).length).toBe(0);
	return res.headers.get("set-cookie");
}
function check(set: string | null, s: Site) {
	expect(set !== null).toBe(true);
	const [pair, ...attrs] = (set ?? "").split(/;\s*/);
	expect(pair?.startsWith(`__Host-mm_${s.siteKey}=`)).toBe(true);
	expect(attrs).toEqual(
		expect.arrayContaining(["Path=/", "HttpOnly", "Secure", "SameSite=Lax"]),
	);
	expect(attrs.some((a) => a.toLowerCase().startsWith("domain="))).toBe(false);
	return pair ?? "";
}
async function events(s: Site) {
	await buffer.settle();
	return (
		await scratch().pool.query<{
			path: string;
			user_id: string | null;
			session_id: string;
			visitor: string;
		}>(
			`select e.path,l.user_id,e.session_id,encode(e.visitor_id,'hex') as visitor from events e left join identity_links l on l.site_id=e.site_id and l.session_id=e.session_id where e.site_id=$1 order by e.path`,
			[s.id],
		)
	).rows;
}
it("rejects prior credentials after switching off and on and resolves only an active cookie for ids()", async () => {
	const s = await site(false);
	const cookie = check(await send(s, page("initial")), s);
	const read = async () => {
		const res = await requestFromPeer(
			app,
			peer,
			`/api/event?site=${s.siteKey}`,
			{
				headers: {
					cookie,
					"user-agent": "YetAnother/3",
					origin: `https://${s.hostnames[0]}`,
					"sec-fetch-site": "same-origin",
				},
			},
		);
		expect(res.status).toBe(200);
		return ((await res.json()) as { ids: { session_id: string } | null }).ids;
	};
	expect((await read())?.session_id === (await events(s))[0]?.session_id).toBe(
		true,
	);
	await sites.update(s.id, { settings: { identity_mode: "cookieless" } });
	await sites.update(s.id, { settings: { identity_mode: "persistent" } });
	expect(await read()).toBeNull();
	check(await send(s, page("new"), cookie), s);
	expect(new Set((await events(s)).map((x) => x.visitor)).size).toBe(2);
});
it("an address-only backend cannot identify a persistent session", async () => {
	const s = await site(false);
	check(await send(s, page("initial")), s);
	const key = await testKey(new PgKeyStore(scratch().pool), {
		scopes: ["ingest"],
		siteId: s.id,
	});
	const res = await requestFromPeer(app, "127.0.0.1", "/v1/identify", {
		method: "POST",
		headers: { "content-type": "application/json", ...key.headers },
		body: JSON.stringify({
			site: s.siteKey,
			user_id: "reader",
			address: peer,
			user_agent: "Test/1",
		}),
	});
	expect(res.status).toBe(200);
	expect(await res.json()).toEqual({ outcome: "no_session" });
	expect((await events(s))[0]?.user_id).toBeNull();
});
it("never uses a consumed nonce to recover the visitor or repeatedly issue when cookies are blocked", async () => {
	const s = await site(false);
	const persistence = randomUUID();
	const cookie = check(await send(s, { ...page("a"), persistence }), s);
	for (const label of ["b", "c"]) {
		expect((await send(s, { ...page(label), persistence })) === null).toBe(
			true,
		);
	}
	expect((await send(s, { ...page("d"), persistence }, cookie)) === null).toBe(
		true,
	);
	const rows = await events(s);
	expect(rows[0]?.visitor === rows[3]?.visitor).toBe(true);
	expect(rows[0]?.visitor !== rows[1]?.visitor).toBe(true);
	expect(rows[1]?.visitor === rows[2]?.visitor).toBe(true);
});
it("expires stale pages, cancels provisional pages on withdrawal and rejects GPC grants", async () => {
	const s = await site(null);
	for (const reason of ["stale", "revoked", "gpc"]) {
		const persistence = randomUUID();
		await send(s, { ...page(reason), persistence });
		if (reason === "stale")
			vi.setSystemTime(new Date(Date.now() + 31 * 60_000));
		if (reason === "revoked")
			await send(s, { type: "consent", consent: false, persistence });
		expect(
			(await send(
				s,
				{ type: "consent", consent: true, persistence },
				"",
				reason === "gpc" ? { "sec-gpc": "1" } : {},
			)) === null,
		).toBe(true);
	}
});
it("deletes only expired credentials during maintenance", async () => {
	const s = await site(false, "persistent", "P1D");
	check(await send(s, page("first")), s);
	vi.setSystemTime(new Date(Date.now() + day));
	check(await send(s, page("other")), s);
	const store = new PgEventStore(scratch().pool);
	await store.deleteExpiredVisitors(new Date());
	expect(
		(
			await scratch().pool.query(
				"select count(*)::int as n from persistent_visitors where site_id=$1",
				[s.id],
			)
		).rows[0].n,
	).toBe(1);
});
it("rejects a credential revoked between session lookup and a proven write", async () => {
	const s = await site(false);
	const cookie = check(await send(s, page("initial")), s);
	const first = (await events(s))[0];
	if (!first || !s.identityGeneration) throw new Error("Missing session");
	const store = new PgEventStore(scratch().pool);
	const credential = {
		generation: s.identityGeneration,
		hash: createHash("sha256")
			.update(cookie.split("=")[1] ?? "")
			.digest(),
	};
	const visitorId = Buffer.from(first.visitor, "hex");
	expect(
		(await store.persistence.read(s.id, credential, new Date()))?.equals(
			visitorId,
		),
	).toBe(true);
	await send(s, { type: "consent", consent: false }, cookie);
	const result = await store.linkSession({
		siteId: s.id,
		userId: "reader",
		at: new Date(),
		visitorId,
		sessionId: first.session_id,
		proof: "browser_proof",
		credential,
	});
	expect(result.outcome).toBe("refused");
	expect((await events(s))[0]?.user_id).toBeNull();
});
it("never backfills earlier sessions from checkout ids or a shared visitor", async () => {
	const s = await site(false);
	const cookie = check(await send(s, page("initial")), s);
	vi.setSystemTime(new Date(Date.now() + day));
	await send(s, page("second"), cookie);
	const second = (await events(s))[1];
	if (!second || !s.identityGeneration) throw new Error("Missing session");
	const store = new PgEventStore(scratch().pool);
	const visitorId = Buffer.from(second.visitor, "hex");
	const current = {
		siteId: s.id,
		at: new Date(),
		visitorId,
		sessionId: second.session_id,
	};
	expect(
		(
			await store.linkSession({
				...current,
				userId: "checkout",
				proof: "backend",
			})
		).outcome,
	).toBe("linked");
	const credential = {
		generation: s.identityGeneration,
		hash: createHash("sha256")
			.update(cookie.split("=")[1] ?? "")
			.digest(),
	};
	expect(
		(
			await store.linkSession({
				...current,
				userId: "different",
				proof: "browser_proof",
				credential,
			})
		).outcome,
	).toBe("shared");
	expect(
		(
			await store.linkSession({
				...current,
				userId: "checkout",
				proof: "browser_proof",
				credential,
			})
		).outcome,
	).toBe("refused");
	expect((await events(s)).map((e) => e.user_id)).toEqual([null, "checkout"]);
});
it("withdrawal during issuance cancels the credential and suppresses the delayed header", async () => {
	const s = await site(null);
	const store = new PgEventStore(scratch().pool);
	const persistence = new Persistence(store.persistence);
	const nonce = randomUUID();
	const headers = new Headers({
		origin: `https://${s.hostnames[0]}`,
		"sec-fetch-site": "same-origin",
	});
	let writes = 0;
	function deferred() {
		let release!: () => void;
		const promise = new Promise<void>((resolve) => {
			release = resolve;
		});
		return { promise, resolve: release };
	}
	const ready = deferred();
	const finish = deferred();
	const issue = store.persistence.issue;
	store.persistence.issue = async (...args) => {
		ready.resolve();
		await finish.promise;
		return issue(...args);
	};
	const current = await persistence.prepare(
		s,
		headers,
		new Date(),
		nonce,
		false,
		false,
		() => writes++,
	);
	await current?.accept?.();
	const started = persistence.control(
		s,
		headers,
		new Date(),
		nonce,
		true,
		() => writes++,
	);
	await ready.promise;
	await persistence.control(s, headers, new Date(), nonce, false, () => {});
	finish.resolve();
	await started;
	expect(writes).toBe(0);
	expect(
		(
			await scratch().pool.query(
				"select count(*)::int as n from persistent_visitors where site_id=$1",
				[s.id],
			)
		).rows[0].n,
	).toBe(0);
});
it.each(["peek", "takeAddress", "takeSite"] as const)(
	"expires the presented credential even when %s refuses withdrawal",
	async (method) => {
		const s = await site(false);
		const cookie = check(await send(s, page("initial")), s);
		const refusal =
			method === "takeSite"
				? vi.spyOn(limiter, method).mockReturnValueOnce("site_rate")
				: vi
						.spyOn(limiter, method)
						.mockReturnValueOnce({ reason: "address_rate", siteId: s.id });
		try {
			const clear = await send(s, { type: "consent", consent: false }, cookie);
			expect(clear?.includes("Max-Age=0")).toBe(true);
			expect(refusal).toHaveBeenCalledOnce();
		} finally {
			refusal.mockRestore();
		}
		const fresh = check(
			await send(s, { ...page("after"), reset: true, consent: true }, cookie),
			s,
		);
		expect(fresh !== cookie).toBe(true);
	},
);
it("never resumes a granted visitor before renewed consent when policy is unset", async () => {
	const s = await site(null);
	const cookie = check(await send(s, { ...page("initial"), consent: true }), s);
	expect((await send(s, page("later"), cookie)) === null).toBe(true);
	expect(new Set((await events(s)).map((e) => e.visitor)).size).toBe(2);
});
it("gates creation on the site, a secure same-origin tracker, consent, GPC and an accepted page", async () => {
	const s = await site();
	for (const other of [
		await site(false, "privacy"),
		await site(false, "cookieless"),
	]) {
		expect(
			(await send(other, { ...page("ignored"), consent: true })) === null,
		).toBe(true);
	}
	const allowed = { ...page("allowed"), consent: true };
	expect((await send(s, page("before"))) === null).toBe(true);
	expect((await send(s, allowed, "", { "sec-gpc": "1" })) === null).toBe(true);
	expect((await send(s, { ...allowed, test: true })) === null).toBe(true);
	expect(await events(s)).toHaveLength(0);
	for (const headers of [
		{ origin: `http://${s.hostnames[0]}` },
		{ origin: "https://wrong.test" },
		{ "sec-fetch-site": "same-site" },
	] as Record<string, string>[]) {
		expect((await send(s, allowed, "", headers)) === null).toBe(true);
	}
	expect((await send(s, { ...allowed, persistence: undefined })) === null).toBe(
		true,
	);
	check(await send(s, allowed), s);
});
it("promotes only this page's provisional session after a grant, never a shared address", async () => {
	const s = await site(null);
	const persistence = randomUUID();
	expect((await send(s, { ...page("before"), persistence })) === null).toBe(
		true,
	);
	expect((await send(s, page("other"))) === null).toBe(true);
	expect((await send(s, { type: "consent", consent: true })) === null).toBe(
		true,
	);
	const cookie = check(
		await send(s, { type: "consent", consent: true, persistence }),
		s,
	);
	expect(
		(await send(s, { ...page("after"), consent: true }, cookie)) === null,
	).toBe(true);
	const rows = await events(s);
	expect(rows.map((x) => x.path)).toEqual(["/after", "/before", "/other"]);
	expect(rows[0]?.session_id === rows[1]?.session_id).toBe(true);
	expect(rows[0]?.visitor === rows[1]?.visitor).toBe(true);
	expect(rows[2]?.visitor !== rows[1]?.visitor).toBe(true);
});
it("joins only this cookie across days and pulls in only its earlier sessions after a proven identify", async () => {
	const s = await site(false);
	const res = await requestFromPeer(
		app,
		"127.0.0.1",
		`/v1/sites/${s.id}/identify-secret`,
		{ method: "POST", headers: owner.headers },
	);
	expect(res.status).toBe(200);
	const { secret } = (await res.json()) as { secret: string };
	const cookie = check(await send(s, page("first")), s);
	check(await send(s, page("second-browser")), s);
	await send(s, { ...page("daily"), persistence: undefined });
	await buffer.settle();
	vi.setSystemTime(new Date(Date.now() + 12 * day));
	expect(
		(await send(s, page("return"), cookie, { "user-agent": "Test/2" })) ===
			null,
	).toBe(true);
	const input = { type: "identify", user_id: "account" };
	await send(
		s,
		{ ...input, proof: identifyProof(secret, s.siteKey, "wrong", new Date()) },
		cookie,
	);
	expect((await events(s)).every((x) => x.user_id === null)).toBe(true);
	await send(
		s,
		{
			...input,
			proof: identifyProof(secret, s.siteKey, "account", new Date()),
		},
		cookie,
	);
	const rows = await events(s);
	expect(rows.map((x) => [x.path, x.user_id])).toEqual([
		["/daily", null],
		["/first", "account"],
		["/return", "account"],
		["/second-browser", null],
	]);
	expect(rows[1]?.session_id !== rows[2]?.session_id).toBe(true);
	expect(rows[1]?.visitor === rows[2]?.visitor).toBe(true);
});
it("refuses renamed cross-site, expired, reset and revoked cookies and never extends a deadline", async () => {
	const s = await site(false, "persistent", "P1D");
	const other = await site(false);
	const made = await send(s, page("a"));
	const cookie = check(made, s);
	expect(made?.includes("Max-Age=86400")).toBe(true);
	check(
		await send(other, page("b"), cookie.replace(s.siteKey, other.siteKey)),
		other,
	);
	vi.setSystemTime(new Date(Date.now() + day - 1));
	expect((await send(s, page("c"), cookie)) === null).toBe(true);
	vi.setSystemTime(new Date(Date.now() + 1));
	const fresh = check(await send(s, page("d"), cookie), s);
	const reset = check(await send(s, { ...page("e"), reset: true }, fresh), s);
	check(await send(s, page("f"), fresh), s);
	expect(
		(await send(s, { type: "consent", consent: false }, reset))?.includes(
			"Max-Age=0",
		),
	).toBe(true);
	check(await send(s, page("g"), reset), s);
	const rows = await events(s);
	expect(rows).toHaveLength(6);
	expect(new Set(rows.map((x) => x.visitor)).size).toBe(5);
});
