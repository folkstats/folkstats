import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { CI_PATH, decide, main, parseRepo } from "./merge-gate.mjs";

const sha = () => randomBytes(20).toString("hex");
const HEAD = sha();
const OLD = sha();

function pr(over = {}) {
	return {
		state: "open",
		merged: false,
		draft: false,
		mergeable: true,
		head: { sha: HEAD },
		...over,
	};
}

let n = 0;
function run(over = {}) {
	n += 1;
	return {
		id: 1000 + n,
		path: CI_PATH,
		head_sha: HEAD,
		status: "completed",
		conclusion: "success",
		created_at: `2026-12-06T10:${String(10 + n).padStart(2, "0")}:00Z`,
		...over,
	};
}

const rows = [
	["green run on the head", pr(), [run()], true, null],
	[
		"green run, path with a ref suffix",
		pr(),
		[run({ path: `${CI_PATH}@refs/pull/9/merge` })],
		true,
		null,
	],
	["no run at all", pr(), [], false, /no ci run/],
	[
		"run from another workflow only",
		pr(),
		[run({ path: ".github/workflows/other.yml" })],
		false,
		/no ci run/,
	],
	[
		"a run named ci but from another file",
		pr(),
		[run({ path: ".github/workflows/ci2.yml", name: "ci" })],
		false,
		/no ci run/,
	],
	[
		"queued run",
		pr(),
		[run({ status: "queued", conclusion: null })],
		false,
		/not finished/,
	],
	[
		"in progress run",
		pr(),
		[run({ status: "in_progress", conclusion: null })],
		false,
		/not finished/,
	],
	["failed run", pr(), [run({ conclusion: "failure" })], false, /failure/],
	[
		"cancelled run",
		pr(),
		[run({ conclusion: "cancelled" })],
		false,
		/cancelled/,
	],
	[
		"timed out run",
		pr(),
		[run({ conclusion: "timed_out" })],
		false,
		/timed_out/,
	],
	["skipped run", pr(), [run({ conclusion: "skipped" })], false, /skipped/],
	[
		"run only for an older commit",
		pr(),
		[run({ head_sha: OLD })],
		false,
		/older commit/,
	],
	[
		"green run for an older commit and a failed one for the head",
		pr(),
		[run({ head_sha: OLD }), run({ conclusion: "failure" })],
		false,
		/failure/,
	],
	[
		"newer queued run after an older green one, same commit",
		pr(),
		[
			run({ created_at: "2026-12-06T09:00:00Z" }),
			run({
				status: "queued",
				conclusion: null,
				created_at: "2026-12-06T09:30:00Z",
			}),
		],
		false,
		/not finished/,
	],
	[
		"newer green run after an older failed one, same commit",
		pr(),
		[
			run({ conclusion: "failure", created_at: "2026-12-06T09:00:00Z" }),
			run({ created_at: "2026-12-06T09:30:00Z" }),
		],
		true,
		null,
	],
	["conflict", pr({ mergeable: false }), [run()], false, /conflict/],
	[
		"mergeable not computed yet",
		pr({ mergeable: null }),
		[run()],
		false,
		/try again/,
	],
	["closed pull request", pr({ state: "closed" }), [run()], false, /not open/],
	[
		"merged pull request",
		pr({ state: "closed", merged: true }),
		[run()],
		false,
		/not open/,
	],
	["draft", pr({ draft: true }), [run()], false, /draft/],
];

describe("merge gate decision", () => {
	it.each(rows)("%s", (_name, pull, runs, ok, reason) => {
		const result = decide(pull, runs);
		expect(result.ok).toBe(ok);
		if (ok) {
			expect(result.sha).toBe(HEAD);
		} else {
			expect(result.reason).toMatch(reason);
			expect(result.reason).not.toContain("\n");
		}
	});
});

describe("repository name", () => {
	it("reads the usual remote forms", () => {
		expect(parseRepo("git@github.com:acme/app.git")).toBe("acme/app");
		expect(parseRepo("https://github.com/acme/app")).toBe("acme/app");
		expect(parseRepo("https://x-access-token@github.com/acme/app.git\n")).toBe(
			"acme/app",
		);
		expect(parseRepo("https://example.com/elsewhere")).toBeNull();
	});
});

function harness(
	routes,
	argv = ["12"],
	env = { GITHUB_REPOSITORY: "acme/app" },
) {
	const out = [];
	const err = [];
	const calls = [];
	const fetchJson = async (path) => {
		calls.push(path);
		const hit = routes(path);
		if (hit instanceof Error) throw hit;
		return hit;
	};
	return {
		out,
		err,
		calls,
		go: () =>
			main({
				argv,
				env,
				fetchJson,
				stdout: (s) => out.push(s),
				stderr: (s) => err.push(s),
			}),
	};
}

const okRoutes = (pull, runs) => (path) =>
	path.includes("/actions/runs") ? { workflow_runs: runs } : pull;

describe("merge gate process", () => {
	it("exits 0 and prints the head commit alone on the last line", async () => {
		const h = harness(okRoutes(pr(), [run()]));
		expect(await h.go()).toBe(0);
		expect(h.out.join("").trimEnd().split("\n").pop()).toBe(HEAD);
		expect(h.err).toEqual([]);
		expect(h.calls[0]).toBe("repos/acme/app/pulls/12");
		expect(h.calls[1]).toContain(`head_sha=${HEAD}`);
	});

	it("exits 1 with one line on stderr and nothing on stdout when red", async () => {
		const h = harness(okRoutes(pr(), [run({ conclusion: "failure" })]));
		expect(await h.go()).toBe(1);
		expect(h.out).toEqual([]);
		expect(h.err.join("").trimEnd().split("\n")).toHaveLength(1);
	});

	it("refuses when the API fails on the pull request", async () => {
		const h = harness(() => new Error("gh api failed with status 502"));
		expect(await h.go()).toBe(1);
		expect(h.out).toEqual([]);
		expect(h.err.join("")).toMatch(/could not read.*502/);
	});

	it("refuses when the API fails on the runs", async () => {
		const h = harness((p) =>
			p.includes("/actions/runs") ? new Error("timeout") : pr(),
		);
		expect(await h.go()).toBe(1);
		expect(h.out).toEqual([]);
		expect(h.err.join("")).toMatch(/could not read.*timeout/);
	});

	it("refuses an answer that is not the expected shape", async () => {
		const h = harness((p) => (p.includes("/actions/runs") ? {} : pr()));
		expect(await h.go()).toBe(1);
		expect(h.err.join("")).toMatch(/unexpected/);
	});

	it("refuses a number that is not digits, before any call", async () => {
		for (const bad of ["12;ls", "-1", "1 2", "", "0x1", "../x"]) {
			const h = harness(() => pr(), [bad]);
			expect(await h.go()).toBe(1);
			expect(h.calls).toEqual([]);
			expect(h.err.join("")).toMatch(/pull request number/);
		}
	});

	it("refuses a repository name that is not owner/name", async () => {
		const h = harness(() => pr(), ["12"], { GITHUB_REPOSITORY: "a/b/../c" });
		expect(await h.go()).toBe(1);
		expect(h.calls).toEqual([]);
	});
});
