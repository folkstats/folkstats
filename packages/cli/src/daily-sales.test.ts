import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { run } from "./run.js";
import { startFakeApi } from "./testing/fake-api.js";
import { fakeApiKey } from "./testing/secrets.js";

const site = randomUUID(),
	key = fakeApiKey(),
	data = {
		day: "2026-03-29",
		time_zone: "Europe/Oslo",
		revision: 1,
		currency: "USD",
		sales: 1,
		refunds: 2,
		gross_minor: 32,
		refunded_minor: 40,
	};
const report = {
	from: data.day,
	to: "2026-03-30",
	source: "site",
	time_zone: data.time_zone,
	days: 2,
	open_days: 0,
	currencies: [
		{
			currency: "USD",
			minor_unit_digits: 2,
			reported_days: 1,
			other_zone_days: [],
			sales: 1,
			refunds: 2,
			gross_minor: 32,
			refunded_minor: 40,
			net_minor: -8,
			rows: [
				{
					day: data.day,
					revision: 1,
					sales: 1,
					refunds: 2,
					gross_minor: 32,
					refunded_minor: 40,
					net_minor: -8,
				},
			],
		},
	],
};
it("sends a complete stdin summary only to its UUID and prints daily coverage and revision in both formats (#406)", async () => {
	const api = await startFakeApi({
		"PUT /v1/sites/{id}/daily-sales": {
			status: 200,
			body: { outcome: "stored" },
		},
		"GET /v1/sites/{id}/daily-sales": { status: 200, body: report },
	});
	const argv = async (args: string[], input = "") => {
		const out: string[] = [];
		const code = await run(["sales", ...args], {
			env: { METRICS_URL: api.url, METRICS_API_KEY: key },
			input: async () => input,
			out: (v) => out.push(v),
			err: (v) => out.push(v),
		});
		return { code, text: out.join("\n") };
	};
	try {
		const raw = JSON.stringify(data);
		const sent = await argv(["send", site, "--json"], raw);
		expect(sent.code).toBe(0);
		expect(JSON.parse(sent.text)).toEqual({ outcome: "stored" });
		expect(api.requests[0]?.path).toBe(`/v1/sites/${site}/daily-sales`);
		expect(JSON.parse(api.requests[0]?.body ?? "")).toEqual(data);
		expect((await argv(["send", site], raw)).text).toContain("stored");
		const answer = await argv([
			"show",
			site,
			"--from",
			report.from,
			"--to",
			report.to,
			"--json",
		]);
		expect(JSON.parse(answer.text)).toEqual(report);
		const plain = await argv(["show", site, "--range", "7d"]);
		expect(plain.text).toContain("1 of 2 days");
		expect(plain.text).toMatch(/2026-03-29.*1.*-8/);
		expect(plain.text).toContain("2026-03-30");
		expect(plain.text).toContain("Missing");
		expect(api.requests.at(-1)?.query.get("preset")).toBe("7d");
		report.days = 1;
		report.to = report.from;
		expect((await argv(["show", site, "--range", "yesterday"])).text).toContain(
			"1 of 1 day reported",
		);
		const n = api.requests.length;
		const canary = randomUUID();
		for (const bad of [
			"",
			raw + " ".repeat(1024),
			raw.replace("32", "3.2e1"),
			`{"sales":22,${raw.slice(1)}`,
			JSON.stringify({ ...data, customer_id: canary }),
			JSON.stringify({ ...data, sales: -1 }),
			JSON.stringify({ ...data, refunds: 0 }),
		]) {
			const res = await argv(["send", site], bad);
			expect(res.code).toBe(2);
			expect(res.text).not.toContain(canary);
		}
		for (const args of [
			["show", site, "--range", "bad"],
			["show", site, "--from", data.day],
			["send", "shop"],
		])
			expect((await argv(args, raw)).code).toBe(2);
		expect(api.requests.length).toBe(n);
	} finally {
		await api.close();
	}
});
