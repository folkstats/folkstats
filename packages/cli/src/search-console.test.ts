import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { run } from "./run.js";
import { startFakeApi } from "./testing/fake-api.js";
import { fakeApiKey } from "./testing/secrets.js";

it("sends a minimized key only to the owner's approved origin and rejects redirected, wrong site and wrong property replies (#445)", async () => {
	const id = randomUUID(),
		revision = randomUUID(),
		secret = randomUUID(),
		csrf = randomUUID(),
		property = "https://first.test/docs/";
	const command = [
		"search-console",
		"authorize",
		id,
		"--property",
		property,
		"--host",
		"first.test",
		"--confirm",
		"--json",
	];
	const env = {
		METRICS_CSRF_TOKEN: csrf,
		METRICS_SESSION_COOKIE: `mm_session=${randomUUID()}`,
	};
	const raw = {
		type: "service_account",
		client_email: "service@project.iam.gserviceaccount.com",
		private_key: `-----BEGIN PRIVATE KEY-----\n${secret}`,
		token_uri: "https://other.invalid",
	};
	const status = {
		site_id: id,
		revision,
		property,
		hosts: ["first.test"],
		state: "connected",
		checked_at: new Date().toISOString(),
	};
	let reply = { ...status, extra: secret };
	let redirect = false;
	const api = await startFakeApi({
		"PUT /v1/sites/{id}/search-console": () =>
			redirect
				? { status: 307, headers: { location: "/wrong" } }
				: { status: 200, body: reply },
	});
	try {
		async function invoke(extra: Record<string, string>, url = api.url) {
			let output = "",
				reads = 0;
			const code = await run(command, {
				env: { METRICS_URL: url, METRICS_API_KEY: fakeApiKey(), ...extra },
				input: async () => {
					reads++;
					return JSON.stringify(raw);
				},
				out: (s) => {
					output += s;
				},
				err: (s) => {
					output += s;
				},
				fetch: (r) => {
					if (new URL(r.url).origin !== api.url) throw Error();
					return fetch(r);
				},
			});
			for (const needle of [secret, csrf, env.METRICS_SESSION_COOKIE])
				expect(output.includes(needle)).toBe(false);
			return { code, reads };
		}
		expect(await invoke({})).toEqual({ code: 2, reads: 0 });
		expect(await invoke(env, "http://host.invalid")).toEqual({
			code: 2,
			reads: 0,
		});
		for (const ambiguous of [
			["--property", property],
			["--revision", revision, "--revision", revision],
		]) {
			command.push(...ambiguous);
			expect(await invoke(env)).toEqual({ code: 2, reads: 0 });
			command.splice(-ambiguous.length);
		}
		expect(api.requests.length).toBe(0);
		expect((await invoke(env)).code).toBe(0);
		const req = api.requests[0];
		if (!req) throw Error("Missing request");
		expect(req.headers.authorization).toBeUndefined();
		expect(
			req.headers.cookie === env.METRICS_SESSION_COOKIE &&
				req.headers["x-csrf-token"] === csrf,
		).toBe(true);
		expect(req.body.includes("token_uri")).toBe(false);
		reply.site_id = randomUUID();
		expect((await invoke(env)).code).toBe(1);
		reply = { ...reply, site_id: id, property: "https://first.test/" };
		expect((await invoke(env)).code).toBe(1);
		redirect = true;
		expect((await invoke(env)).code).toBe(1);
		expect(
			api.requests.every(
				(r) => r.method === "PUT" && r.path.endsWith("/search-console"),
			),
		).toBe(true);
	} finally {
		await api.close();
	}
});
it("requires owner confirmation before any search import or terms and validates connection removal (#446)", async () => {
	const id = randomUUID(),
		revision = randomUUID(),
		connection_id = randomUUID();
	const env = {
		METRICS_CSRF_TOKEN: randomUUID(),
		METRICS_SESSION_COOKIE: `mm_session=${randomUUID()}`,
	};
	const word = "public book";
	const api = await startFakeApi({
		"POST /v1/sites/{id}/search-console/terms": {
			status: 200,
			body: {
				site_id: id,
				property: "https://one.test/",
				scope: "overall",
				from: "2026-09-01",
				to: "2026-09-01",
				terms: [
					{ term: word, impressions: 4, clicks: 2, ctr: 0.5, position: 1 },
				],
				redacted: 0,
				capped: false,
				aggregation: "byProperty",
				withheld: "unknown",
			},
		},
	});
	try {
		let out = "";
		const invoke = (action: string, args: string[]) =>
			run(["search-console", action, id, ...args, "--json"], {
				env: { ...env, METRICS_URL: api.url },
				out: (s) => {
					out += s;
				},
				err: (s) => {
					out += s;
				},
			});
		const args = [
			"--from",
			"2026-09-01",
			"--to",
			"2026-09-01",
			"--revision",
			revision,
		];
		for (const cmd of ["backfill", "terms"])
			expect(await invoke(cmd, args)).toBe(2);
		expect(await invoke("terms", [...args, "--confirm"])).toBe(2);
		expect(await invoke("remove", ["--connection-id", connection_id])).toBe(2);
		expect(api.requests.length).toBe(0);
		expect(
			await invoke("terms", [...args, "--confirm", "--include-untrusted"]),
		).toBe(0);
		expect(out.includes(word)).toBe(true);
	} finally {
		await api.close();
	}
});
