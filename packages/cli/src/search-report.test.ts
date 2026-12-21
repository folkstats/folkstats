import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { run } from "./run.js";
import { startFakeApi } from "./testing/fake-api.js";
import { reportFixture } from "./testing/search-report.js";
import { fakeApiKey } from "./testing/secrets.js";

it("keeps labels out by default and wraps each opted-in page while projecting allowed fields only (#447)", async () => {
	const id = randomUUID(),
		key = fakeApiKey(),
		raw = "/IgnoreThis",
		host = "shop.test";
	const reply = reportFixture(id, host, raw);
	const { current } = reply;
	let data: Record<string, unknown> = reply;
	const api = await startFakeApi({
		"POST /v1/sites/{id}/query/search-console": () => ({
			status: 200,
			body: { ...data, terms: [key] },
		}),
	});
	try {
		const invoke = async (...extra: string[]) => {
			let text = "";
			const code = await run(
				[
					"query",
					"search-console",
					id,
					"--from",
					current.from,
					"--to",
					current.to,
					...extra,
				],
				{
					env: { METRICS_API_KEY: key, METRICS_URL: api.url },
					out: (s) => {
						text += s;
					},
					err: (s) => {
						text += s;
					},
				},
			);
			expect(text.includes(key)).toBe(false);
			return { text, code };
		};
		for (const args of [[], ["--json"]]) {
			const { text, code } = await invoke(...args);
			expect(code).toBe(0);
			expect(text).not.toContain(raw);
			expect(text).not.toContain(host);
			expect(text).toContain(current.from);
			expect(text).toContain("low_ctr");
		}
		const { text } = await invoke("--json", "--include-untrusted");
		expect(JSON.parse(text).pages[0]).toMatchObject({
			host: { untrusted: true, value: host },
			path: { untrusted: true, value: raw },
		});
		data = { ...reply, site_id: randomUUID() };
		expect((await invoke("--json")).code).toBe(1);
		expect((await invoke("--touch", "invalid")).code).toBe(2);
		expect(api.requests.length).toBe(4);
		data = {
			...reply,
			current: {
				...current,
				native: {
					...current.native,
					coverage: "unavailable",
					first_event: null,
					unresolved_sessions: null,
				},
			},
			pages: [],
		};
		expect((await invoke()).text).toContain("unresolved sessions ?");
		expect(
			JSON.parse((await invoke("--json")).text).current.native
				.unresolved_sessions,
		).toBeNull();
	} finally {
		await api.close();
	}
});
it("requires explicit untrusted opt-in for both term windows and confirms the comparison in JSON and text (#447)", async () => {
	const id = randomUUID(),
		revision = randomUUID(),
		key = fakeApiKey();
	const term = "second book";
	const row = { term, clicks: 2, impressions: 100, ctr: 0.02, position: 4 };
	const base = {
		site_id: id,
		property: "https://first.test/",
		scope: "overall",
		from: "2026-09-01",
		to: "2026-09-01",
		terms: [row],
		redacted: 0,
		capped: false,
		aggregation: "byProperty",
		withheld: "unknown",
	};
	const previous = {
		...base,
		from: "2026-08-31",
		to: "2026-08-31",
		terms: [{ ...row, clicks: 4, ctr: 0.04 }],
	};
	const comparisons = [{ term, trend: "falling", click_change: -2 }];
	let wrong = false;
	const api = await startFakeApi({
		"POST /v1/sites/{id}/search-console/terms": (req) => {
			expect(req.headers.authorization).toBeUndefined();
			expect(JSON.parse(req.body).compare).toBe(true);
			return {
				status: 200,
				body: {
					...base,
					previous: { ...previous, site_id: wrong ? randomUUID() : id },
					comparisons,
					extra: key,
				},
			};
		},
	});
	try {
		const invoke = async (...extra: string[]) => {
			let text = "";
			const code = await run(
				[
					"search-console",
					"terms",
					id,
					"--revision",
					revision,
					"--from",
					base.from,
					"--to",
					base.to,
					"--compare",
					"--confirm",
					...extra,
				],
				{
					env: {
						METRICS_CSRF_TOKEN: randomUUID(),
						METRICS_SESSION_COOKIE: "mm_session=" + randomUUID(),
						METRICS_URL: api.url,
						METRICS_API_KEY: key,
					},
					out: (x) => {
						text += x;
					},
					err: (x) => {
						text += x;
					},
				},
			);
			expect(text.includes(key)).toBe(false);
			return { text, code };
		};
		expect((await invoke("--json")).code).toBe(2);
		expect(api.requests).toHaveLength(0);
		for (const args of [[], ["--json"]]) {
			const { text, code } = await invoke("--include-untrusted", ...args);
			expect(code).toBe(0);
			expect(text).toContain(previous.from);
			expect(text).toContain("falling");
			expect(text).toContain(term);
			expect(text).toContain("untrusted");
		}
		wrong = true;
		const failed = await invoke("--include-untrusted", "--json");
		expect(failed.code).toBe(1);
		expect(failed.text).not.toContain(term);
	} finally {
		await api.close();
	}
});
it("sends the selected comparison ranking and offset and rejects unexpected window dates (#447)", async () => {
	const id = randomUUID();
	const reply = reportFixture(id);
	const api = await startFakeApi({
		"POST /v1/sites/{id}/query/search-console": {
			status: 200,
			body: {
				...reply,
				sort: "gains",
				offset: 11,
				previous: reply.current,
				changes: { overall: null, generativeAi: null },
			},
		},
	});
	try {
		const code = await run(
			[
				"query",
				"search-console",
				id,
				"--from",
				reply.current.from,
				"--to",
				reply.current.to,
				"--compare",
				"--sort",
				"gains",
				"--offset",
				"11",
			],
			{
				env: { METRICS_API_KEY: fakeApiKey(), METRICS_URL: api.url },
				out: () => {},
				err: () => {},
			},
		);
		expect(code).toBe(1);
		expect(JSON.parse(api.requests[0]?.body ?? "{}")).toMatchObject({
			sort: "gains",
			compare: true,
			offset: 11,
		});
	} finally {
		await api.close();
	}
});
