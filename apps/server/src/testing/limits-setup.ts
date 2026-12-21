import { relative, resolve } from "node:path";
import {
	beforeAll,
	type RunnerTestFile,
	type RunnerTestSuite,
	TestRunner,
} from "vitest";
import { DEFAULT_LIMIT_MS, RAISES, SELF_CHECK } from "./raised-limits.js";

/**
 * Loaded before every integration file (#218). Once the file's tests are
 * collected, it reads the limit vitest will apply to each test and to each
 * `beforeAll`, `beforeEach`, `aroundAll` and `aroundEach` hook, whatever
 * syntax set it: a number after the function, an options object,
 * `vi.setConfig` in the file or in a module it imports, an alias of `it`,
 * `test.extend`, `it.each`, `it.fails` or `it.skipIf`. A file that raises one
 * and is not on `RAISES` fails before its first test, and so does a file on
 * `RAISES` that raises none.
 *
 * vitest 5.1.2 has six kinds of suite hook (`beforeAll`, `afterAll`,
 * `aroundAll`, `beforeEach`, `afterEach`, `aroundEach`, the keys of its
 * `SuiteHooks`). It keeps the limit of four of them on the hook, and of
 * `afterAll` and `afterEach` inside a closure.
 *
 * Blind spot. A limit raised for an `afterAll` or `afterEach` hook alone, by
 * its own argument or by `vi.setConfig`, is not seen, and neither is the
 * limit of an `onTestFailed` or `onTestFinished` handler, which a test adds
 * while it runs.
 *
 * `limits-self-check.itest.ts` raises one limit of each of the five kinds
 * this reads. The check fails there when it did not see all five, so a reader
 * that went blind after an upgrade of vitest says so instead of passing.
 */
const server = resolve(import.meta.dirname, "../..");
/** Where vitest keeps the limit of a `beforeAll` or `beforeEach` hook. */
const HOOK_LIMIT = Symbol.for("VITEST_CLEANUP_TIMEOUT");
/** Where vitest keeps the limit of an `aroundAll` or `aroundEach` hook. */
const AROUND_LIMIT = Symbol.for("VITEST_AROUND_TIMEOUT");

/** The kinds of limit this reads, each with where vitest keeps it on a hook. */
const HOOK_READERS = [
	["beforeAll", HOOK_LIMIT],
	["beforeEach", HOOK_LIMIT],
	["aroundAll", AROUND_LIMIT],
	["aroundEach", AROUND_LIMIT],
] as const;
/**
 * The kinds the self-test must see, written out and not taken from the
 * readers, so a reader that is dropped is missed here.
 */
const KINDS = ["test", "beforeAll", "beforeEach", "aroundAll", "aroundEach"];

interface Raise {
	kind: string;
	where: string;
}

const raised = (limit: unknown) =>
	typeof limit === "number" && (limit > DEFAULT_LIMIT_MS || limit <= 0);

function raisesIn(suite: RunnerTestSuite | RunnerTestFile): Raise[] {
	const found: Raise[] = [];
	const hooks = TestRunner.getSuiteHooks(suite) as unknown as
		| Record<string, unknown[]>
		| undefined;
	for (const [kind, key] of HOOK_READERS) {
		for (const hook of hooks?.[kind] ?? []) {
			const limit = (hook as Record<symbol, unknown>)[key];
			if (raised(limit)) {
				found.push({ kind, where: `${kind} in "${suite.name}", ${limit} ms` });
			}
		}
	}
	for (const task of suite.tasks) {
		if (task.type === "suite") found.push(...raisesIn(task));
		else if (task.type === "test" && raised(task.timeout)) {
			found.push({
				kind: "test",
				where: `test "${task.name}", ${task.timeout} ms`,
			});
		}
	}
	return found;
}

// vitest reads a hook's first parameter as its fixtures, and that must be
// written as a pattern. The file is the second.
// biome-ignore lint/correctness/noEmptyPattern: see above
beforeAll(({}, file) => {
	const name = relative(server, (file as RunnerTestFile).filepath)
		.split("\\")
		.join("/");
	const found = raisesIn(file as RunnerTestFile);
	if (name === SELF_CHECK) {
		const seen = new Set(found.map((raise) => raise.kind));
		const blind = KINDS.filter((kind) => !seen.has(kind));
		if (blind.length > 0) {
			throw new Error(
				`The check of raised limits saw no raised ${blind.join(", ")} in its own self-test ${SELF_CHECK}. Its reader of ${blind.join(", ")} went blind, so a raise of that kind anywhere would pass unseen. See src/testing/limits-setup.ts.`,
			);
		}
	}
	if (found.length > 0 && !(name in RAISES)) {
		throw new Error(
			`${name} raises a limit above ${DEFAULT_LIMIT_MS} ms: ${found.map((raise) => raise.where).join("; ")}. Add it to RAISES in src/testing/raised-limits.ts with the reason, or lower the limit.`,
		);
	}
	if (found.length === 0 && name in RAISES) {
		throw new Error(
			`${name} is on RAISES in src/testing/raised-limits.ts but raises no limit. Take it off the list.`,
		);
	}
});
