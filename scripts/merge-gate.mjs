// The merge gate. `node scripts/merge-gate.mjs <pull request number>` exits 0
// only when the pull request is open, not a draft, has no conflict, and the
// newest run of the ci workflow for its current head commit finished with
// success. On success the last line of stdout is the head commit, so the
// caller can pass it to the merge. Anything else, an API error included, is
// exit 1 with one line on stderr that says why.
import { spawn, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

export const CI_PATH = ".github/workflows/ci.yml";

function workflowPath(run) {
	// Some runs report the path with a "@ref" suffix.
	return String(run.path ?? "").split("@")[0];
}

function newestFirst(a, b) {
	const byTime = String(b.created_at).localeCompare(String(a.created_at));
	return byTime !== 0 ? byTime : Number(b.id) - Number(a.id);
}

// Pure. `pull` and `runs` are plain data from the REST API. Returns
// { ok: true, sha } or { ok: false, reason } with a one-line reason.
export function decide(pull, runs) {
	if (pull.merged || pull.state !== "open") {
		return { ok: false, reason: "the pull request is not open" };
	}
	if (pull.draft) {
		return { ok: false, reason: "the pull request is a draft" };
	}
	if (pull.mergeable === null || pull.mergeable === undefined) {
		return {
			ok: false,
			reason:
				"GitHub has not worked out whether the pull request merges yet, try again in a few seconds",
		};
	}
	if (pull.mergeable === false) {
		return {
			ok: false,
			reason: "the pull request has a conflict with its base branch",
		};
	}
	const head = pull.head.sha;
	const ci = runs.filter((r) => workflowPath(r) === CI_PATH);
	if (ci.length === 0) {
		return { ok: false, reason: "no ci run exists for this pull request" };
	}
	const current = ci.filter((r) => r.head_sha === head).sort(newestFirst);
	if (current.length === 0) {
		return {
			ok: false,
			reason: `the ci runs found are for an older commit, none for the head ${head}`,
		};
	}
	const latest = current[0];
	if (latest.status !== "completed") {
		return {
			ok: false,
			reason: `the ci run for ${head} is not finished (${latest.status})`,
		};
	}
	if (latest.conclusion !== "success") {
		return {
			ok: false,
			reason: `the ci run for ${head} ended with ${latest.conclusion}`,
		};
	}
	return { ok: true, sha: head };
}

export function parseRepo(remote) {
	const match = /github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(
		String(remote).trim(),
	);
	return match ? match[1] : null;
}

function ghApi(path) {
	return new Promise((resolve, reject) => {
		const child = spawn("gh", ["api", path], {
			stdio: ["ignore", "pipe", "pipe"],
		});
		let out = "";
		let err = "";
		child.stdout.on("data", (d) => {
			out += d;
		});
		child.stderr.on("data", (d) => {
			err += d;
		});
		child.on("error", (e) => reject(new Error(`could not run gh (${e.code})`)));
		child.on("close", (code) => {
			if (code !== 0) {
				const first = err.trim().split("\n")[0].slice(0, 200);
				reject(new Error(`gh api exited ${code}${first ? `, ${first}` : ""}`));
				return;
			}
			try {
				resolve(JSON.parse(out));
			} catch {
				reject(new Error("gh api did not return JSON"));
			}
		});
	});
}

function repoFromGit() {
	const r = spawnSync("git", ["remote", "get-url", "origin"], {
		encoding: "utf8",
	});
	return r.status === 0 ? parseRepo(r.stdout) : null;
}

export async function main({
	argv,
	env,
	fetchJson = ghApi,
	stdout = (s) => process.stdout.write(s),
	stderr = (s) => process.stderr.write(s),
	findRepo = repoFromGit,
}) {
	const refuse = (why) => {
		stderr(`merge gate refuses, ${why}\n`);
		return 1;
	};
	const number = argv[0];
	if (argv.length !== 1 || !/^[0-9]+$/.test(number ?? "")) {
		return refuse("give the pull request number, digits only");
	}
	const repo = env.GITHUB_REPOSITORY || findRepo();
	if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo) || repo.includes("..")) {
		return refuse("could not tell which repository, set GITHUB_REPOSITORY");
	}
	let pull;
	let runs;
	try {
		pull = await fetchJson(`repos/${repo}/pulls/${number}`);
	} catch (e) {
		return refuse(`could not read the pull request (${e.message})`);
	}
	const sha = pull?.head?.sha;
	if (typeof sha !== "string" || !/^[0-9a-f]{40}$/.test(sha)) {
		return refuse("the pull request answer had an unexpected shape");
	}
	try {
		const body = await fetchJson(
			`repos/${repo}/actions/runs?head_sha=${sha}&per_page=100`,
		);
		runs = body?.workflow_runs;
	} catch (e) {
		return refuse(`could not read the workflow runs (${e.message})`);
	}
	if (!Array.isArray(runs)) {
		return refuse("the workflow runs answer had an unexpected shape");
	}
	const result = decide(pull, runs);
	if (!result.ok) return refuse(result.reason);
	stdout(`${result.sha}\n`);
	return 0;
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	main({ argv: process.argv.slice(2), env: process.env }).then((code) => {
		process.exitCode = code;
	});
}
