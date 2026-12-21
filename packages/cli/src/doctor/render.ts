import { escapeText } from "../escape.js";
import { type CheckResult, STATUSES, type Status } from "./framework.js";

/**
 * How `doctor` prints (#97). One line for each result, and a line of the fix
 * under it. The status is a word and not only a symbol, `blind` is in capitals
 * as `FAIL` is and `pass` is not, and its message starts with the words
 * "Could not see", so a terminal with no colour, a screen reader and a script
 * that reads the first word all tell it from a pass. `WARN` (#290) is in
 * capitals too, and its message never starts with those words, so a warning
 * and a blind check never read alike. Every line is escaped
 * once, here, because it can hold a name the server sent.
 */

const LABEL: Record<Status, string> = {
	pass: "pass",
	warn: "WARN",
	fail: "FAIL",
	blind: "BLIND",
	skip: "skip",
};

export function counts(
	results: readonly CheckResult[],
): Record<Status, number> {
	const out = { pass: 0, warn: 0, fail: 0, blind: 0, skip: 0 };
	for (const result of results) out[result.status] += 1;
	return out;
}

export function renderText(results: readonly CheckResult[]): string[] {
	const subjectOf = (r: CheckResult) =>
		r.site === null ? r.id : `${r.id} (${r.site})`;
	const labelWidth = Math.max(...STATUSES.map((s) => LABEL[s].length));
	const idWidth = Math.max(0, ...results.map((r) => subjectOf(r).length));
	const lines: string[] = [];
	for (const result of results) {
		lines.push(
			escapeText(
				`${LABEL[result.status].padEnd(labelWidth)}  ${subjectOf(result).padEnd(idWidth)}  ${result.message}`,
			),
		);
		if (result.fix !== null) {
			lines.push(
				escapeText(
					`${" ".repeat(labelWidth)}  ${"".padEnd(idWidth)}  Fix  ${result.fix}`,
				),
			);
		}
	}
	const n = counts(results);
	lines.push(
		"",
		`${n.pass} passed, ${n.warn} warned, ${n.fail} failed, ${n.blind} blind, ${n.skip} skipped.`,
	);
	if (n.warn > 0) {
		lines.push(
			"A warning is a state that is often a mistake and sometimes intended, and the check cannot tell which. Read it and decide. It does not change the exit code.",
		);
	}
	if (n.blind > 0 || n.skip > 0) {
		lines.push(
			"A blind check says nothing about whether that part works. It could not look, which is not a pass. A skipped check did not run.",
		);
	}
	return lines;
}
