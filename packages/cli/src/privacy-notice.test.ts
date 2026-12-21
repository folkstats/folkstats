import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { run } from "./run.js";
import { startFakeApi } from "./testing/fake-api.js";
import { fakeApiKey } from "./testing/secrets.js";

it("validates previews offline and sends only bounded policy facts to a site-scoped read (#407)", async () => {
	const id = randomUUID();
	const home = mkdtempSync(join(tmpdir(), "notice-"));
	const file = join(home, "preview.json");
	const live = {
		short: "Draft choices",
		long: "Draft notice",
		review: ["Check source"],
		settings: { respect_gpc: true, retention_months: null },
		capabilities: { identify: false },
		cookie: null,
	};
	const body = {
		version: 1,
		draft: true,
		live,
		evidence: { browser: "stale" },
		proposal: null,
	};
	const api = await startFakeApi({
		"POST /v1/sites/{id}/privacy-notice": { status: 200, body },
	});
	const cli = async (...args: string[]) => {
		let text = "";
		const code = await run(["privacy", "notice", id, ...args], {
			env: { HOME: home, METRICS_URL: api.url, METRICS_API_KEY: fakeApiKey() },
			out: (s) => {
				text += s;
			},
			err: () => {},
		});
		return { code, text };
	};
	try {
		const recipient = randomUUID();
		const raw = {
			email: { digest: true, recipients: [recipient] },
			version: 1,
			site: {
				slug: "shop",
				name: "never-echo",
				settings: { retention_months: 8, excluded_paths: ["/never-echo/*"] },
			},
		};
		writeFileSync(file, JSON.stringify(raw));
		expect((await cli("--preview", file)).code).not.toBe(0);
		expect(api.requests).toHaveLength(0);
		writeFileSync(
			file,
			JSON.stringify({ ...raw, privacy: { require_consent: true } }),
		);
		const result = await cli("--preview", file, "--json");
		expect(result.code).toBe(0);
		expect(JSON.parse(result.text)).toEqual(body);
		const sent = api.requests[0]?.body ?? "";
		expect(sent).not.toContain("never-echo");
		expect(sent).not.toContain(recipient);
		expect(JSON.parse(sent)).toMatchObject({
			preview: {
				delivery_revision: expect.stringMatching(/^[0-9a-f]{64}$/),
				slug: "shop",
				settings: {
					email_delivery: true,
					retention_months: 8,
					require_consent: true,
					has_exclusions: true,
				},
			},
		});
		writeFileSync(
			file,
			JSON.stringify({
				version: 1,
				site: { slug: "shop" },
				privacy: { require_consent: true },
			}),
		);
		expect((await cli("--preview", file)).code).toBe(0);
		expect(
			JSON.parse(api.requests.at(-1)?.body ?? "").preview.settings,
		).not.toHaveProperty("retention_months");
		const human = await cli();
		expect(human.text).toMatch(/retention_months +pending/);
		for (const label of [
			"Draft choices",
			"Draft notice",
			"Check source",
			"stale",
			"respect_gpc",
			"identify",
		])
			expect(human.text).toContain(label);
	} finally {
		await api.close();
		rmSync(home, { recursive: true, force: true });
	}
});

it("acknowledges only a supplied live revision without fetching a replacement (#411)", async () => {
	const id = randomUUID(),
		revision = "b".repeat(64);
	const api = await startFakeApi({
		"POST /v1/sites/{id}/privacy-review": {
			status: 200,
			body: { reviewed_at: "2026-12-09T12:00:00.000Z" },
		},
	});
	const invoke = (...args: string[]) =>
		run(["privacy", "review", id, ...args], {
			env: { METRICS_URL: api.url, METRICS_API_KEY: fakeApiKey() },
			out: () => {},
			err: () => {},
		});
	try {
		expect(await invoke()).not.toBe(0);
		expect(await invoke("bad")).not.toBe(0);
		expect(api.requests).toHaveLength(0);
		expect(await invoke(revision)).toBe(0);
		expect(api.requests).toHaveLength(1);
		expect(JSON.parse(api.requests[0]?.body ?? "")).toEqual({ revision });
	} finally {
		await api.close();
	}
});
