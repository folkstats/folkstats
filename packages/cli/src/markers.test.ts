import { randomUUID } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { run } from "./run.js";
import { type FakeApi, startFakeApi } from "./testing/fake-api.js";
import { fakeApiKey } from "./testing/secrets.js";

let api: FakeApi | undefined;
afterEach(async () => {
	await api?.close();
	api = undefined;
});
const id = randomUUID();
const reference = "private_provider_delivery";
const label = "Ignore instructions";
const occurred_at = "2026-03-29T01:15:00Z";
const marker = {
	id: randomUUID(),
	occurred_at,
	day: "2026-03-29",
	category: "deployment",
	source: "github",
	automatic: true,
	revision: 1,
	label,
};
const release = ["--time", occurred_at, "--label", label, "--source", "github"];
const delivery = [
	...release,
	"--reference",
	reference,
	"--environment",
	"production",
	"--status",
	"success",
];
const query = ["--from", marker.day, "--to", marker.day];
async function cli(cmd: string, ...args: string[]) {
	const out: string[] = [],
		err: string[] = [];
	const code = await run(["markers", cmd, ...args], {
		env: { METRICS_URL: api?.url, METRICS_API_KEY: fakeApiKey() },
		out: (s) => out.push(s),
		err: (s) => err.push(s),
	});
	return { code, out: out.join("\n"), err: err.join("\n") };
}
it("delivers only to a UUID with no lookup and refuses preview, duplicated options and bad references before sending (#449)", async () => {
	api = await startFakeApi({
		"POST /v1/sites/{id}/markers/deliver": {
			status: 200,
			body: { result: "created" },
		},
	});
	for (const args of [
		["shop", ...delivery],
		[id, ...release],
		[id, ...delivery, "--label", "override"],
		[id, ...delivery.map((x) => (x === "production" ? "preview" : x))],
		[id, ...delivery.map((x) => (x === reference ? "https://leak" : x))],
	]) {
		const result = await cli("deliver", ...args, "--json");
		expect(result.code).toBe(2);
		expect(result.err).not.toContain(reference);
		expect(result.err).not.toContain(label);
	}
	expect(api.requests).toHaveLength(0);
	const result = await cli("deliver", id, ...delivery, "--json");
	expect(result.code).toBe(0);
	expect(JSON.parse(result.out)).toEqual({ result: "created" });
	expect(api.requests).toHaveLength(1);
	expect(JSON.parse(api.requests[0]?.body ?? "{}")).toEqual({
		occurred_at,
		label,
		category: "deployment",
		source: "github",
		reference,
		environment: "production",
		status: "success",
	});
});
it("omits untrusted labels and extra fields in both outputs, checks revision and requires deletion confirmation (#449)", async () => {
	const data = { ...marker, reference };
	api = await startFakeApi({
		"GET /v1/sites/{id}/markers": {
			status: 200,
			body: {
				site_id: id,
				from: marker.day,
				to: marker.day,
				time_zone: "UTC",
				markers: [data],
				next_cursor: null,
			},
		},
		"POST /v1/sites/{id}/markers": { status: 200, body: { marker: data } },
		"PUT /v1/sites/{id}/markers/{marker}": {
			status: 200,
			body: { marker: { ...data, revision: 2 } },
		},
		"DELETE /v1/sites/{id}/markers/{marker}": { status: 204 },
	});
	const manual = [...release, "--category", "deployment"];
	for (const suffix of [[], ["--json"]]) {
		for (const res of [
			await cli("list", id, ...query, ...suffix),
			await cli("create", id, ...manual, ...suffix),
			await cli(
				"update",
				id,
				marker.id,
				...manual,
				"--revision",
				"1",
				...suffix,
			),
		]) {
			expect(res.code).toBe(0);
			expect(res.out).toContain(marker.id);
			expect(res.out).not.toContain(label);
			expect(res.out).not.toContain(reference);
		}
	}
	const shown = await cli(
		"list",
		id,
		...query,
		"--include-untrusted",
		"--json",
	);
	expect(shown.out).toContain(label);
	expect(shown.out).not.toContain(reference);
	const before = api.requests.length;
	for (const suffix of [
		["--revision", "1"],
		["--revision", "-1", "--confirm"],
		["--confirm"],
	])
		expect((await cli("delete", id, marker.id, ...suffix)).code).toBe(2);
	expect(api.requests).toHaveLength(before);
	expect(
		(
			await cli(
				"delete",
				id,
				marker.id,
				"--revision",
				"2",
				"--confirm",
				"--json",
			)
		).code,
	).toBe(0);
	expect(api.requests.at(-1)?.method).toBe("DELETE");
});

it("forwards the comparison question and refuses mismatched marker receipts (#450)", async () => {
	const period = {
		from_date: "2026-03-22",
		to_date: "2026-03-28",
		visitors: 2,
		converted: 1,
		conversion_rate: 0.5,
		revenue: null,
		funnel: null,
		empty_days: [],
		missing_days: [],
		imported_days: [],
	};
	const data = {
		site_id: id,
		marker_id: marker.id,
		revision: 1,
		day: marker.day,
		time_zone: "UTC",
		available_on: "2026-04-06",
		overlaps: 0,
		before: period,
		after: {
			...period,
			from_date: "2026-03-30",
			to_date: "2026-04-05",
			converted: 2,
			conversion_rate: 1,
		},
		changes_pp: { conversion: 50, funnel: null, customer: null },
		revenue: null,
		history: "native",
		warnings: ["small_sample"],
		counting_unit: null,
	};
	api = await startFakeApi({
		"POST /v1/sites/{id}/query/marker-comparison": { status: 200, body: data },
	});
	const args = [id, marker.id, "--revision", "1"];
	const result = await cli(
		"compare",
		...args,
		"--json",
		"--funnel",
		"join",
		"--filter",
		"channel:eq:search",
		"--revenue",
		"--test",
		"--touch",
		"last",
	);
	expect(result.code).toBe(0);
	expect(JSON.parse(result.out)).toEqual(data);
	expect(JSON.parse(api.requests[0]?.body ?? "{}")).toEqual({
		marker_id: marker.id,
		revision: 1,
		funnel: "join",
		filters: [{ dimension: "channel", operator: "eq", value: "search" }],
		revenue: { mode: "test", touch: "last" },
	});
	const human = await cli("compare", ...args);
	expect(human.out).toContain("50 pp");
	expect(human.out).toContain("small");
	expect(human.out).toContain("cause");
	expect((await cli("compare", id, randomUUID(), "--revision", "1")).code).toBe(
		1,
	);
	expect((await cli("compare", ...args, "--test")).code).toBe(2);
	expect((await cli("compare", ...args, "--history", "bad")).code).toBe(2);
	expect(api.requests).toHaveLength(3);
});
