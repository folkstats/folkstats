import { expect, it } from "vitest";
import { createAddressWatch, WINDOW_MS } from "../address-watch.js";
import { createApp } from "../app.js";
import { createTrustedProxies } from "../client-address.js";
import {
	BROWSER_USER_AGENT,
	captureLogger,
	fakeKeyStore,
	fakeOwnerStore,
	fakeSiteStore,
	fakeStore,
	ownerSession,
	requestFromPeer,
	testKey,
	testOptions,
} from "../test-helpers.js";
import { createVisitorResolver } from "../visitors.js";

const path = "/v1/doctor/one-address";
const proxy = "172.30.85.2";
async function fixture(proxies: string[] = [], enabled = true) {
	const store = fakeStore();
	const sites = fakeSiteStore();
	const site = await sites.create({
		name: "Shop",
		slug: "shop",
		hostnames: ["shop.test"],
		timeZone: "UTC",
		baseCurrency: "USD",
		settings: {},
	});
	const owners = fakeOwnerStore();
	const owner = await ownerSession(owners);
	const keys = fakeKeyStore();
	const { logger } = captureLogger();
	let now = 0;
	const watch = createAddressWatch({ logger, now: () => now });
	const trusted = createTrustedProxies(proxies);
	const visitors = createVisitorResolver({
		store,
		trusted,
		...(enabled && { watch }),
	});
	const app = createApp(
		testOptions({
			dashboardOrigin: "http://127.0.0.1:9",
			store,
			sites,
			owners,
			keys,
			visitors,
			trustedProxies: trusted,
		}),
	);
	const read = (headers: Record<string, string> = owner.headers) =>
		requestFromPeer(app, proxy, path, { method: "GET", headers });
	async function send(header: string, peer = proxy) {
		const res = await requestFromPeer(app, peer, "/api/event", {
			method: "POST",
			headers: {
				"content-type": "text/plain",
				"user-agent": BROWSER_USER_AGENT,
				"x-forwarded-for": header,
			},
			body: JSON.stringify({
				site: site.siteKey,
				type: "pageview",
				url: "https://shop.test/",
			}),
		});
		expect(res.status).toBe(202);
	}
	return {
		read,
		store,
		send,
		watch,
		keys,
		site,
		expire: () => {
			now += WINDOW_MS + 1;
		},
	};
}
it.each([
	["off", [], proxy, true],
	["other peer", ["172.30.85.3"], proxy, true],
	["trusted", [proxy], proxy, false],
	["direct visitor", [proxy], "172.30.85.4", true],
] as const)(
	"counts a forged forwarded address only from the trusted peer (%s)",
	async (_, proxies, peer, raised) => {
		const t = await fixture([...proxies]);
		for (let i = 1; i <= 50; i++) await t.send(`198.51.100.${i}`, peer);
		expect(t.watch.state()).toEqual({ raised, looked: 50 });
		expect(t.store.events).toHaveLength(50);
		expect(
			new Set(t.store.events.map((e) => e.visitorId?.toString("hex"))).size,
		).toBe(raised ? 1 : 50);
	},
);
it("reads the current process only, expires idle traffic and ignores forged prefixes", async () => {
	const t = await fixture([proxy]);
	const status = async () => {
		const res = await t.read();
		expect(res.status).toBe(200);
		expect(res.headers.get("cache-control")).toContain("no-store");
		return res.json();
	};
	expect(await status()).toEqual({ status: "insufficient" });
	for (let i = 1; i < 50; i++) await t.send(`198.51.100.${i}, 203.0.113.1`);
	expect(await status()).toEqual({ status: "insufficient" });
	await t.send("203.0.113.1");
	expect(await status()).toEqual({ status: "raised" });
	t.expire();
	expect(await status()).toEqual({ status: "insufficient" });
	for (let i = 1; i <= 50; i++) await t.send(`203.0.113.${i}`);
	expect(await status()).toEqual({ status: "clear" });
});
it("returns only a state to an owner or install-wide read key", async () => {
	const t = await fixture([], false);
	expect((await t.read({})).status).toBe(401);
	for (const scopes of [["manage"], ["ingest"], ["revenue"]] as const) {
		const key = await testKey(t.keys, { scopes: [...scopes] });
		expect((await t.read(key.headers)).status).toBe(403);
	}
	const restricted = await testKey(t.keys, {
		scopes: ["read"],
		siteId: t.site.id,
	});
	expect((await t.read(restricted.headers)).status).toBe(403);
	const all = await testKey(t.keys, { scopes: ["read"] });
	expect(await (await t.read(all.headers)).json()).toEqual({
		status: "unavailable",
	});
});
