import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { run } from "./run.js";
import { startFakeApi } from "./testing/fake-api.js";
import { fakeApiKey } from "./testing/secrets.js";

it("refuses delete and exclude without --confirm before reading private input", async () => {
	const actor = randomUUID(),
		id = randomUUID(),
		key = fakeApiKey();
	const api = await startFakeApi({
		"POST /v1/sites/{id}/actors/delete": {
			status: 200,
			body: { outcome: "deleted" },
		},
		"POST /v1/sites/{id}/actors/exclude": {
			status: 200,
			body: { outcome: "excluded" },
		},
	});
	let reads = 0;
	const call = async (args: string[], value: string = actor) => {
		const out: string[] = [];
		const code = await run(args, {
			env: { METRICS_URL: api.url, METRICS_API_KEY: key },
			input: async () => {
				reads++;
				return value + "\n";
			},
			out: (v) => out.push(v),
			err: (v) => out.push(v),
		});
		expect(out.join("")).not.toContain(actor);
		return { code, text: out.join("") };
	};
	try {
		for (const action of ["delete", "exclude"]) {
			const args = [action, id, "--type", "user"];
			const result = await call(args);
			expect(result.code).toBe(2);
			expect(result.text).toContain("--confirm");
		}
		expect(reads).toBe(0);
		expect(api.requests).toHaveLength(0);
		for (const action of ["delete", "exclude"]) {
			const args = [action, id, "--type", "user", "--confirm"];
			expect((await call(args, actor + "\nsecond")).code).toBe(2);
			expect((await call(args)).code).toBe(0);
			expect(api.requests.at(-1)?.path).toBe(
				"/v1/sites/" + id + "/actors/" + action,
			);
			expect(JSON.parse(api.requests.at(-1)?.body ?? "")).toEqual({
				actor,
				type: "user",
				confirm: true,
			});
		}
		expect(api.requests).toHaveLength(2);
	} finally {
		await api.close();
	}
});

it("prunes disallowed traits only for a confirmed exact site UUID and returns just the count (#221)", async () => {
	const id = randomUUID();
	const api = await startFakeApi({
		"POST /v1/sites/{id}/traits/prune": { status: 200, body: { removed: 4 } },
	});
	const call = async (...args: string[]) => {
		const out: string[] = [];
		const code = await run(["sites", "prune-traits", ...args], {
			env: { METRICS_URL: api.url, METRICS_API_KEY: fakeApiKey() },
			out: (v) => out.push(v),
			err: (v) => out.push(v),
		});
		return { code, text: out.join("") };
	};
	try {
		expect((await call(id)).text).toContain("--confirm");
		expect((await call("shop", "--confirm")).code).toBe(2);
		expect(api.requests).toHaveLength(0);
		const result = await call(id, "--confirm", "--json");
		expect(result.code).toBe(0);
		expect(JSON.parse(result.text)).toEqual({ removed: 4 });
		expect(api.requests).toHaveLength(1);
		expect(api.requests[0]?.path).toBe(`/v1/sites/${id}/traits/prune`);
		expect(JSON.parse(api.requests[0]?.body ?? "")).toEqual({ confirm: true });
	} finally {
		await api.close();
	}
});
