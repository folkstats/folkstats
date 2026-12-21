import { afterEach, describe, expect, it, vi } from "vitest";
import { STRIPE_API_VERSION } from "../stripe/version.js";
import { closeServer, listen } from "../test-helpers.js";
import {
	deliver,
	FAKE_STRIPE_MAX_ENDPOINTS,
	fakeEvent,
	newSigningSecret,
	serializeEvent,
	signatureHeader,
	startFakeStripeApi,
} from "./fake-stripe.js";

/**
 * The fake Stripe of #29 does what `docs/stripe-notes.md` says, and never
 * sends anything off this machine.
 */

const NOW = new Date("2026-12-10T12:00:00.000Z");

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("the fake Stripe (#29)", () => {
	it("makes a new secret each time, with the prefix of the notes", () => {
		const a = newSigningSecret();
		const b = newSigningSecret();
		expect(a).not.toBe(b);
		expect(a.startsWith(["whsec", ""].join("_"))).toBe(true);
		expect(a.length).toBeGreaterThan(40);
	});

	it("builds a snapshot event in the pinned version", () => {
		const event = fakeEvent({
			type: "invoice.paid",
			object: { id: "in_1" },
		});
		expect(event.object).toBe("event");
		expect(event.api_version).toBe(STRIPE_API_VERSION);
		expect(event.livemode).toBe(false);
		expect(event.id).toMatch(/^evt_/);
		expect(event.data.object).toEqual({ id: "in_1" });
		expect(serializeEvent(event)).toContain('\n  "id": ');
	});

	it("signs with t, one v1 for each secret, a v0 for a sandbox and the debug entries when asked", () => {
		const header = signatureHeader(
			"{}",
			[newSigningSecret(), newSigningSecret()],
			{
				at: NOW,
				sandbox: true,
				debug: true,
			},
		);
		const keys = header.split(",").map((entry) => entry.split("=")[0]);
		expect(keys).toEqual([
			"t",
			"v1",
			"v1",
			"v0",
			"secret",
			"destination",
			"payload",
		]);
		expect(header.startsWith(`t=${NOW.getTime() / 1000},`)).toBe(true);
	});

	it("refuses to send to a host that is not a loopback name, before anything is sent", async () => {
		const sent = vi.fn(async () => new Response(null, { status: 200 }));
		vi.stubGlobal("fetch", sent);
		for (const url of [
			"https://example.com/v1/integrations/stripe/x",
			"http://10.0.0.1:3210/v1/integrations/stripe/x",
			"http://127.0.0.1.example.com/x",
			"http://server:3210/x",
		]) {
			await expect(deliver(url, "{}", "t=1"), url).rejects.toThrow("loopback");
		}
		expect(sent).not.toHaveBeenCalled();
	});

	it("sends a POST with the JSON content type and the signature to a loopback server", async () => {
		const seen: { method?: string; type?: string; signature?: string }[] = [];
		const { server, port } = await listen((req, res) => {
			seen.push({
				method: req.method,
				type: req.headers["content-type"],
				signature: req.headers["stripe-signature"] as string,
			});
			req.resume();
			req.on("end", () => res.end());
		});
		try {
			const res = await deliver(`http://127.0.0.1:${port}/hook`, "{}", "t=1");
			expect(res.status).toBe(200);
			expect(seen).toEqual([
				{
					method: "POST",
					type: "application/json; charset=utf-8",
					signature: "t=1",
				},
			]);
		} finally {
			await closeServer(server);
		}
	});
});

describe("the fake of Stripe's endpoints API (#42)", () => {
	const form = (pairs: [string, string][]) =>
		new URLSearchParams(pairs).toString();

	it("answers the secret on a create only, keeps it through an update, and shows a key only its own account and mode", async () => {
		const api = await startFakeStripeApi();
		try {
			const key = api.key({ account: "acct_a", livemode: false });
			const other = api.key({ account: "acct_b", livemode: false });
			const live = api.key({ account: "acct_a", livemode: true });
			const call = (k: string, method: string, path: string, body?: string) =>
				fetch(`${api.url}${path}`, {
					method,
					headers: {
						authorization: `Bearer ${k}`,
						...(body === undefined
							? {}
							: { "content-type": "application/x-www-form-urlencoded" }),
					},
					...(body === undefined ? {} : { body }),
				});
			const made = await call(
				key,
				"POST",
				"/v1/webhook_endpoints",
				form([
					["url", "https://stats.example.com/v1/integrations/stripe/x"],
					["enabled_events[]", "invoice.paid"],
					["api_version", STRIPE_API_VERSION],
					["metadata[molted_metrics_site]", "x"],
				]),
			);
			expect(made.status).toBe(200);
			const created = (await made.json()) as Record<string, unknown>;
			expect(typeof created.secret).toBe("string");
			expect(created.metadata).toEqual({ molted_metrics_site: "x" });
			const id = created.id as string;
			const listed = (await (
				await call(key, "GET", "/v1/webhook_endpoints?limit=100")
			).json()) as { data: Record<string, unknown>[] };
			expect(listed.data.map((e) => e.id)).toEqual([id]);
			expect(listed.data[0]?.secret).toBeUndefined();
			const updated = await call(
				key,
				"POST",
				`/v1/webhook_endpoints/${id}`,
				form([["enabled_events[]", "refund.created"]]),
			);
			expect(((await updated.json()) as { secret?: string }).secret).toBe(
				undefined,
			);
			expect(api.endpoints("acct_a", false)[0]?.secret).toBe(created.secret);
			expect(api.endpoints("acct_a", false)[0]?.enabled_events).toEqual([
				"refund.created",
			]);
			const versioned = await call(
				key,
				"POST",
				`/v1/webhook_endpoints/${id}`,
				form([["api_version", STRIPE_API_VERSION]]),
			);
			expect(versioned.status).toBe(400);
			for (const k of [other, live]) {
				const seen = (await (
					await call(k, "GET", "/v1/webhook_endpoints")
				).json()) as { data: unknown[] };
				expect(seen.data).toEqual([]);
				expect(
					(await call(k, "GET", `/v1/webhook_endpoints/${id}`)).status,
				).toBe(404);
			}
			expect(
				(await call(key, "DELETE", `/v1/webhook_endpoints/${id}`)).status,
			).toBe(200);
			expect(api.endpoints("acct_a", false)).toEqual([]);
		} finally {
			await api.close();
		}
	});

	it("refuses an unknown key, a missing permission, a local URL, plain HTTP in live mode and a seventeenth endpoint", async () => {
		const api = await startFakeStripeApi();
		try {
			const create = (key: string, url: string) =>
				fetch(`${api.url}/v1/webhook_endpoints`, {
					method: "POST",
					headers: {
						authorization: `Bearer ${key}`,
						"content-type": "application/x-www-form-urlencoded",
					},
					body: form([
						["url", url],
						["enabled_events[]", "invoice.paid"],
					]),
				});
			const unknown = ["rk", "test", "0".repeat(48)].join("_");
			expect((await create(unknown, "https://a.example.com/")).status).toBe(
				401,
			);
			const reader = api.key({
				account: "acct_r",
				livemode: false,
				permissions: ["webhook_read"],
			});
			expect((await create(reader, "https://a.example.com/")).status).toBe(403);
			const key = api.key({ account: "acct_c", livemode: false });
			for (const url of [
				"http://127.0.0.1:3210/x",
				"http://localhost/x",
				"http://192.168.1.2/x",
				"http://server/x",
			]) {
				expect((await create(key, url)).status, url).toBe(400);
			}
			const live = api.key({ account: "acct_c", livemode: true });
			expect((await create(live, "http://a.example.com/")).status).toBe(400);
			for (let n = 0; n < FAKE_STRIPE_MAX_ENDPOINTS; n += 1) {
				expect((await create(key, `https://a.example.com/${n}`)).status).toBe(
					200,
				);
			}
			const more = await create(key, "https://a.example.com/more");
			expect(more.status).toBe(400);
			expect(JSON.stringify(await more.json())).not.toContain("live");
			// The other mode of the same account counts apart (an assumption in the notes).
			expect((await create(live, "https://a.example.com/live")).status).toBe(
				200,
			);
			expect(
				api.requests.every((r) => !JSON.stringify(r).includes("whsec")),
			).toBe(true);
		} finally {
			await api.close();
		}
	});
});
