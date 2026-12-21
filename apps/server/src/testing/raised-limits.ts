/**
 * The limits of the integration suite (#218). A test or a hook may wait 30
 * seconds. Raising that is the easy way out of every timeout, so a file that
 * raises a limit is on `RAISES` with the reason, and a new raise is a
 * reviewed line here. `limits-setup.ts` reads every limit at run time and
 * fails a file that raises one and is not on the list, or that is on the
 * list and raises none.
 */
export const DEFAULT_LIMIT_MS = 30_000;

/** The file that raises one limit of each kind the check reads. */
export const SELF_CHECK = "src/testing/limits-self-check.itest.ts";

/**
 * The integration files that raise a limit, from the server package, and
 * why. Each reason names what the time is spent on and where it was measured.
 */
export const RAISES: Record<string, string> = {
	"src/testing/limits-self-check.itest.ts":
		"The check's own self-test, one raised limit of each kind it reads.",
	"src/cli.itest.ts":
		"Its hooks build and start the server as a process, and wait for it to listen.",
	"src/demo/cli.itest.ts":
		"Its tests seed in process, most after migrating a new database. Measured on #257.",
	"src/demo/seed.itest.ts":
		"Every test seeds once or more, some the default dataset. Measured on #218.",
	"src/jobs/switch.itest.ts":
		"The limit is above the sum of the test's own deadlines, so one of those speaks first.",
	"src/shutdown-drain.itest.ts":
		"It starts the server as a process and stops it with a signal while it drains.",
	"src/store/invariants-plan.itest.ts":
		"Its hook fills tens of thousands of rows before it reads a plan.",
	"src/store/journey-steps.itest.ts":
		"Two tests walk every page of a journey of 300 events a session. Measured on #218.",
	"src/store/query-equivalence.itest.ts":
		"It compares thousands of answers with the statements from before #158.",
};
