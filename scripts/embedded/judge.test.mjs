import { expect, it } from "vitest";
import { complete, judge, mix, phases } from "./judge.mjs";

const requests = mix("2026-12-01");
function reply({ id, from, to, days }) {
	const group = { status: "ok", rows: [], more: false };
	return {
		status: "ok",
		from,
		to,
		zone: "UTC",
		views: days,
		visitors: days,
		dailyStatus: "ok",
		daily: Array.from({ length: days }, (_, n) => ({
			day: new Date(Date.parse(from) + 86400000 * n).toISOString().slice(0, 10),
			views: 1,
			visitors: 1,
		})),
		sources: group,
		countries: group,
		devices: group,
		clicks: { status: "ok", clicks: days, clickers: days },
		links: {
			status: "ok",
			rows: [{ label: id, clicks: days, clickers: days }],
		},
	};
}
const serial = new Map(requests.map((r) => [r.path, reply(r)]));
function sample() {
	return {
		rows: requests.map((r) => ({ ...r, ms: 100, status: 200, body: reply(r) })),
		site: [{ ms: 30, status: 200, correct: true }],
		attempts: 1,
		elapsedMs: 50,
		calls: 168,
		cacheMs: 0,
		accepted: 1,
		stored: 1,
		drops: 0,
		peakMiB: 30,
		ownerDenied: true,
	};
}
const check = (data) => judge(requests, serial, data);
it("drives four clients, alternating owners with exactly half busy in each window", () => {
	expect(phases.map((p) => [p.parallel, p.cacheMs])).toEqual([
		[32, 0],
		[4, 0],
		[4, 15000],
	]);
	expect(requests).toHaveLength(24);
	for (const days of [7, 30, 366])
		expect(
			requests.filter((r) => r.days === days && r.id === "p_01"),
		).toHaveLength(4);
	for (let n = 0; n < 6; n++)
		expect(
			requests.slice(n * 4, n * 4 + 4).filter((r) => r.owner === "fern"),
		).toHaveLength(2);
	for (let i = 4; i < 24; i++)
		expect(requests[i].owner).not.toBe(requests[i - 4].owner);
	expect(check(sample()).pass).toBe(true);
});
it("fails a swapped customer's result even when only the link labels differ", () => {
	const data = sample();
	data.rows[0].body.links = data.rows[1].body.links;
	expect(check(data).wrong).toBe(1);
	expect(check(data).pass).toBe(false);
});
it("rejects partial, malformed and empty impostors including in the baseline", () => {
	const r = requests[0];
	for (const patch of [
		{ status: "partial" },
		{ links: { status: "timeout", rows: [] } },
		{ daily: [] },
		{ clicks: { status: "ok" } },
		{ sources: null },
		{ visitors: null },
	]) {
		const data = sample();
		Object.assign(data.rows[0].body, patch);
		expect(complete(r, data.rows[0].body)).toBe(false);
		expect(check(data).pass).toBe(false);
	}
});
it("applies nearest rank and catches a miss in one window and an overall miss", () => {
	const data = sample();
	data.rows[0].ms = 3001;
	expect(check(data).overall.p95).toBe(100);
	expect(check(data).windows[7].p95).toBe(3001);
	expect(check(data).pass).toBe(false);
	data.rows[1].ms = 3001;
	expect(check(data).overall.p95).toBe(3001);
	expect(check(data).pass).toBe(false);
	for (const r of data.rows) r.ms = 1001;
	expect(check(data).pass).toBe(false);
});
it("counts failures and fails missing traffic, drops, memory, access or totals checks", () => {
	for (const patch of [
		{ site: [] },
		{ site: [{ ms: 2001, status: 200, correct: true }] },
		{ site: [{ ms: 10, status: 200, correct: false }] },
		{ stored: 0 },
		{ attempts: 0 },
		{ accepted: 0 },
		{ drops: 1 },
		{ peakMiB: 257 },
		{ peakMiB: 0 },
		{ ownerDenied: false },
		{ rows: [] },
	]) {
		expect(check({ ...sample(), ...patch }).pass).toBe(false);
	}
	const data = sample();
	data.rows[0].status = 503;
	data.rows[1].status = 504;
	data.rows[2].status = 500;
	expect(check(data)).toMatchObject({
		pass: false,
		busy: 1,
		timeouts: 1,
		errors: 1,
	});
});
it("distinguishes partial reports caused by upstream busy and timeout responses", () => {
	const data = sample();
	for (const [row, reason] of [
		[data.rows[0], "busy"],
		[data.rows[1], "timeout"],
	]) {
		row.status = 502;
		row.body = { status: "partial", devices: { status: reason } };
	}
	expect(check(data)).toMatchObject({
		pass: false,
		busy: 1,
		timeouts: 1,
		errors: 0,
	});
});
it("rejects empty or incomplete seed dimensions even with matching totals", async () => {
	const { validateSerial } = await import("./measure.mjs");
	const r = requests[3];
	const b = reply(r);
	b.links.rows = [
		{ label: "p_04 primary", clicks: 3, clickers: 3 },
		{ label: "p_04 secondary", clicks: 4, clickers: 4 },
	];
	const group = (labels) => ({
		status: "ok",
		more: false,
		rows: labels.map((label, i) => ({ label, visitors: i + 3 })),
	});
	b.sources = group(["source-7.test", "source-8.test"]);
	b.devices = group(["desktop", "mobile"]);
	b.countries = group(["NO", "DE"]);
	expect(validateSerial(r, b)).toBe(true);
	expect(validateSerial(r, { ...b, countries: b.devices })).toBe(false);
	expect(
		validateSerial(r, {
			...b,
			sources: group(["source-1.test", "source-2.test"]),
		}),
	).toBe(false);
	expect(
		validateSerial(r, {
			...b,
			links: {
				status: "ok",
				rows: [
					{ label: "p_04 secondary", clicks: 3, clickers: 3 },
					{ label: "p_04 primary", clicks: 4, clickers: 4 },
				],
			},
		}),
	).toBe(false);

	for (const dimension of ["countries", "devices", "sources"]) {
		expect(
			validateSerial(r, { ...b, [dimension]: { ...b[dimension], rows: [] } }),
		).toBe(false);
		expect(
			validateSerial(r, {
				...b,
				[dimension]: { ...b[dimension], rows: b[dimension].rows.slice(0, 1) },
			}),
		).toBe(false);
	}
});

it("checks actual cache reuse against the seven upstream calls per cold report", () => {
	for (const [calls, cacheMs, pass] of [
		[168, 0, true],
		[84, 0, false],
		[168, 15000, false],
		[84, 15000, true],
		[0, 15000, false],
		[83, 15000, false],
	]) {
		expect(check({ ...sample(), calls, cacheMs }).pass).toBe(pass);
	}
});
it("fails an under-driven phase even if all collected rows made it through", () => {
	const slow = { ...sample(), elapsedMs: 2450 };
	expect(check(slow).pass).toBe(false);
	const collected = { ...slow, attempts: 25, accepted: 25, stored: 25 };
	expect(check(collected).pass).toBe(false);
	expect(check({ ...collected, site: Array(3).fill(slow.site[0]) }).pass).toBe(
		true,
	);
});
