import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { createApp } from "../app.js";
import {
	fakeOwnerStore,
	fakeSiteStore,
	ownerSession,
	requestFromPeer,
	testOptions,
} from "../test-helpers.js";

it("bounds each funnel list page and continues after the last returned slug", async () => {
	const sites = fakeSiteStore("extended");
	const owners = fakeOwnerStore();
	const owner = await ownerSession(owners);
	const site = await sites.create({
		name: "Shop",
		slug: "shop",
		hostnames: ["shop.test"],
		timeZone: "UTC",
		baseCurrency: "USD",
		settings: {},
	});
	const rows = Array.from({ length: 21 }, (_, i) => ({
		slug: `f-${10 + i}`,
		name: "Join",
		steps: [{ event: "signup" }, { path: "/welcome" }],
		window_days: 7,
		managed_by: "dashboard" as const,
	}));
	const app = createApp(
		testOptions({
			dashboardOrigin: "http://127.0.0.1:9",
			sites,
			owners,
			funnels: {
				list: async (_id, after, limit) => {
					expect(limit).toBe(21);
					return rows.filter((row) => row.slug > after).slice(0, limit);
				},
				get: async () => null,
				create: async () => false,
				replace: async () => false,
				remove: async () => false,
			},
		}),
	);
	const read = (query = "") =>
		requestFromPeer(app, "127.0.0.1", `/v1/sites/${site.id}/funnels${query}`, {
			headers: owner.headers,
		});
	expect(await (await read()).json()).toEqual({
		funnels: rows.slice(0, 20),
		next_after: "f-29",
	});
	expect(await (await read("?after=f-29")).json()).toEqual({
		funnels: rows.slice(20),
		next_after: null,
	});
	expect((await read("?after=bad%20slug")).status).toBe(400);
});

it("keeps config funnels read-only in a dashboard session and names metrics.config.json", async () => {
	const sites = fakeSiteStore("extended");
	const owners = fakeOwnerStore();
	const owner = await ownerSession(owners);
	const site = await sites.create({
		name: "Shop",
		slug: "shop",
		hostnames: ["shop.test"],
		timeZone: "UTC",
		baseCurrency: "USD",
		settings: {},
	});
	const stored = {
		slug: "join",
		name: "Join",
		steps: [{ event: "signup" }, { path: "/welcome" }],
		window_days: 7,
		managed_by: "config" as const,
	};
	const revision = randomUUID();
	let writes = 0;
	const app = createApp(
		testOptions({
			dashboardOrigin: "http://127.0.0.1:9",
			sites,
			owners,
			funnels: {
				list: async () => [stored],
				get: async (_id, _slug, include) =>
					include ? { ...stored, revision } : stored,
				create: async () => true,
				replace: async (_, f) => {
					if (f.managed_by !== "config") return false;
					writes++;
					return true;
				},
				remove: async () => false,
			},
		}),
	);
	async function call(method: string, suffix: string, body?: object) {
		return requestFromPeer(
			app,
			"127.0.0.1",
			`/v1/sites/${site.id}/funnels${suffix}`,
			{
				method,
				headers: { ...owner.headers, "content-type": "application/json" },
				...(body && { body: JSON.stringify(body) }),
			},
		);
	}
	expect(await (await call("GET", "/join")).json()).toEqual(stored);
	expect(
		await (await call("GET", "/join?include_revision=true")).json(),
	).toEqual({ ...stored, revision });
	expect((await call("GET", "/join?include_revision=false")).status).toBe(400);
	for (const reply of [
		await call("PUT", "/join", { ...stored, managed_by: "dashboard" }),
		await call("PUT", `/join?if_revision=${revision}`, {
			...stored,
			managed_by: "dashboard",
		}),
		await call("PUT", "/join", stored),
		await call("PUT", `/join?adopt_revision=${randomUUID()}`, stored),
		await call("DELETE", "/join"),
		await call("DELETE", "/join?managed_by=config&confirm=true"),
		await call("POST", "", stored),
	]) {
		expect.soft(reply.status).toBe(403);
		expect.soft(await reply.json()).toMatchObject({
			error: {
				code: "forbidden",
				message: expect.stringContaining("metrics.config.json"),
			},
		});
	}
	expect(writes).toBe(0);
	expect(
		(
			await call("POST", "", {
				...stored,
				slug: "new",
				managed_by: "dashboard",
			})
		).status,
	).toBe(201);
});

it("checks a dashboard revision without permitting adoption (#560)", async () => {
	const sites = fakeSiteStore("extended");
	const owners = fakeOwnerStore();
	const owner = await ownerSession(owners);
	const site = await sites.create({
		name: "Shop",
		slug: "shop",
		hostnames: ["shop.test"],
		timeZone: "UTC",
		baseCurrency: "USD",
		settings: {},
	});
	const stored = {
		slug: "join",
		name: "Join",
		steps: [{ path: "/" }, { event: "signup" }],
		window_days: 7,
		managed_by: "dashboard" as const,
	};
	const revision = randomUUID();
	const app = createApp(
		testOptions({
			dashboardOrigin: "http://127.0.0.1:9",
			owners,
			sites,
			funnels: {
				list: async () => [stored],
				get: async () => stored,
				create: async () => false,
				replace: async (_, f, adoption, expected) => {
					expect(adoption).toBeUndefined();
					expect(f.purpose).toBe("signup");
					return expected === revision;
				},
				remove: async () => false,
			},
		}),
	);
	const save = (query: string) =>
		requestFromPeer(
			app,
			"127.0.0.1",
			`/v1/sites/${site.id}/funnels/join?if_revision=${query}`,
			{
				method: "PUT",
				headers: { ...owner.headers, "content-type": "application/json" },
				body: JSON.stringify({ ...stored, purpose: "signup" }),
			},
		);
	expect((await save(revision)).status).toBe(200);
	expect((await save(randomUUID())).status).toBe(409);
	expect((await save("bad")).status).toBe(400);
	expect((await save(`${revision}&adopt_revision=${revision}`)).status).toBe(
		400,
	);
});
